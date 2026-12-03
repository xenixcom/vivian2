<template>
  <ion-page>
    <ion-header><ion-toolbar><ion-title>Recorder</ion-title></ion-toolbar></ion-header>
    <ion-content class="ion-padding">
      <p>狀態：{{ state }}</p>
      <p v-if="inbox.files.length || inbox.errors.length" class="notice">
        Cache 尚有 {{ inbox.files.length }} 份待處理 WAV／{{ inbox.errors.length }} 項讀取問題。
        如需保留，請在下次開始錄音前到「歷史」頁保存；開始新錄音會清除舊 Cache。
      </p>
      <div class="controls">
        <ion-button :disabled="state !== 'idle' || busy" @click="startRecording">開始錄音</ion-button>
        <ion-button :disabled="state !== 'recording' || busy" @click="pauseRecording">暫停</ion-button>
        <ion-button :disabled="state !== 'paused' || busy" @click="resumeRecording">繼續</ion-button>
        <ion-button :disabled="!['recording','paused'].includes(state) || busy" @click="stopRecording">停止</ion-button>
        <ion-button :disabled="!['recording','paused'].includes(state) || busy" color="medium" @click="cancelRecording">取消</ion-button>
      </div>
      <div class="controls">
        <ion-button size="small" fill="outline" @click="checkPermissions">檢查權限</ion-button>
        <ion-button size="small" fill="outline" @click="requestPermissions">請求權限</ion-button>
        <ion-button size="small" fill="outline" @click="getOptions">取得選項</ion-button>
      </div>
      <p v-if="info">{{ info }}</p>
      <p v-if="error" class="error">{{ error }}</p>
      <div v-if="audioUrl">
        <p>最新錄音試聽（下次錄製前請先保存至歷史）：</p>
        <audio :src="audioUrl" controls />
      </div>
    </ion-content>
  </ion-page>
</template>

<script setup lang="ts">
import { ref, inject, onMounted, onUnmounted } from 'vue';
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { Filesystem } from '@capacitor/filesystem';
import { IonPage, IonHeader, IonToolbar, IonTitle, IonContent, IonButton } from '@ionic/vue';
import { Recorder, parseRecorderError, type RecorderState } from '@/plugins/recorder';
// TODO(CLEANUP): Cache Inbox 相關引用與操作待確認；目前保留 Recorder／History 行為。
import { inspectRecorderCacheInbox, serializeCacheOperation, type RecorderCacheInbox, type CacheFilesystem } from '@/recorder/recorderCacheInbox';

const state = ref<RecorderState>('idle');
const error = ref('');
const info = ref('');
const audioUrl = ref('');
const busy = ref(false);
const inbox = inject<RecorderCacheInbox>('vivianRecorderCacheInbox', { files: [], errors: [] });
const handles: PluginListenerHandle[] = [];

async function refreshCache() {
  if (!Capacitor.isNativePlatform()) return;
  const scan = await inspectRecorderCacheInbox(Filesystem as unknown as CacheFilesystem);
  inbox.files.splice(0, inbox.files.length, ...scan.files);
  inbox.errors.splice(0, inbox.errors.length, ...scan.errors);
}
function showError(raw: unknown) {
  const parsed = parseRecorderError(raw);
  error.value = `[${parsed.numCode}] ${parsed.code}: ${parsed.message}${parsed.detail ? ` (${parsed.detail})` : ''}`;
}
async function run(command: () => Promise<unknown>) {
  if (busy.value) return;
  busy.value = true; error.value = '';
  try { await command(); } catch (cause) { showError(cause); }
  finally { busy.value = false; }
}
function startRecording() {
  return run(() => serializeCacheOperation(async () => {
    // Share a single gate with History save/discard across both tabs.
    // The UI state is not authoritative after a Bridge/Service recreation.
    if ((await Recorder.getState()).state !== 'idle') {
      throw new Error('Recorder 目前不是 idle，不能開始新錄音。');
    }
    audioUrl.value = '';
    info.value = '';
    await Recorder.start({ auto: false });
    const options = await Recorder.getOptions();
    if (options.unavailableEffects?.length) info.value = `不支援：${options.unavailableEffects.join('、')}`;
  }));
}
function pauseRecording() { return run(() => Recorder.pause()); }
function resumeRecording() { return run(() => Recorder.resume()); }
function stopRecording() { return run(() => Recorder.stop()); }
function cancelRecording() { return run(() => Recorder.cancel()); }
function getOptions() { return run(async () => { info.value = JSON.stringify(await Recorder.getOptions()); }); }
function checkPermissions() { return run(async () => { info.value = JSON.stringify(await Recorder.checkPermissions()); }); }
function requestPermissions() { return run(async () => { info.value = JSON.stringify(await Recorder.requestPermissions()); }); }

onMounted(async () => {
  if (!Capacitor.isNativePlatform()) { info.value = '此 Recorder 僅支援 Android／iOS 原生 App。'; return; }
  try {
    if (!Capacitor.isPluginAvailable('Recorder')) throw new Error('Recorder Native Plugin 尚未載入');
    handles.push(await Recorder.addListener('state', ({ state: next }) => {
      state.value = next;
      if (next === 'idle') void refreshCache();
    }));
    handles.push(await Recorder.addListener('duration', ({ duration, rmsDb, peakDb }) => {
      info.value = `時長 ${(duration / 1000).toFixed(1)}s，RMS ${rmsDb.join('/')} dBFS，Peak ${peakDb.join('/')} dBFS`;
    }));
    handles.push(await Recorder.addListener('data', (data) => {
      info.value = `已完成 ${data.duration} ms、${data.size} bytes；請到歷史頁保存。`;
      audioUrl.value = Capacitor.convertFileSrc(data.uri);
      void refreshCache();
    }));
    handles.push(await Recorder.addListener('error', showError));
    state.value = (await Recorder.getState()).state;
  } catch (cause) { showError(cause); }
});
onUnmounted(() => { for (const h of handles) void h.remove(); });
</script>

<style scoped>
.controls { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:16px; }
.notice { color:var(--ion-color-warning-shade); }
.error { color:var(--ion-color-danger); white-space:pre-wrap; }
</style>
