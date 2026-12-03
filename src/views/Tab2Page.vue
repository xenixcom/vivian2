<template>
  <ion-page>
    <ion-header><ion-toolbar><ion-title>錄音歷史</ion-title></ion-toolbar></ion-header>
    <ion-content class="ion-padding">
      <p>舊錄音必須先移至 App 歷史，才能開始下一次錄音。</p>
      <p v-if="recorderState !== 'idle'" class="notice">Recorder {{ recorderState }}：禁止搬移或刪除 Cache WAV。</p>
      <ion-button size="small" fill="outline" @click="refreshAll">重新整理</ion-button>
      <p v-if="error" class="error">{{ error }}</p>
      <section v-if="inbox.files.length">
        <h3>待處理的 Cache WAV</h3>
        <div v-for="wav in inbox.files" :key="wav.name">
          <p>{{ wav.name }}（{{ wav.size }} bytes）<span v-if="wav.status !== 'valid'" class="error">— 無效：{{ wav.detail }}</span></p>
          <div class="controls">
            <ion-button size="small" :disabled="busy || recorderState !== 'idle' || wav.status !== 'valid'" @click="save(wav)">移到歷史</ion-button>
            <ion-button size="small" color="danger" fill="outline" :disabled="busy || recorderState !== 'idle'" @click="discard(wav)">捨棄</ion-button>
          </div>
        </div>
      </section>
      <p v-for="problem in inbox.errors" :key="problem" class="error">Cache：{{ problem }}</p>
      <section>
        <h3>已保存的 WAV</h3>
        <p v-if="!history.length">尚無已保存錄音。</p>
        <div v-for="record in history" :key="record.name">
          <p>{{ record.name }}</p>
          <audio :src="record.url" controls preload="none" />
        </div>
      </section>
    </ion-content>
  </ion-page>
</template>

<script setup lang="ts">
import { ref, inject, onMounted } from 'vue';
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { IonPage, IonHeader, IonToolbar, IonTitle, IonContent, IonButton, onIonViewWillEnter } from '@ionic/vue';
import { Recorder, type RecorderState } from '@/plugins/recorder';
// TODO(CLEANUP): Cache Inbox 相關引用與操作待確認；目前保留 Recorder／History 行為。
import { keepRecorderWav, inspectRecorderCacheInbox, serializeCacheOperation,
  type RecorderCacheInbox, type PreviousWav, type CacheFilesystem } from '@/recorder/recorderCacheInbox';

const inbox = inject<RecorderCacheInbox>('vivianRecorderCacheInbox', { files: [], errors: [] });
const history = ref<{ name: string; url: string }[]>([]);
const busy = ref(false);
const error = ref('');
const recorderState = ref<RecorderState | 'unknown'>('unknown');
const folder = 'recordings';
const cacheFS = Filesystem as unknown as CacheFilesystem;

async function ensureIdle() {
  // UI state alone is never sufficient for a destructive filesystem operation.
  const current = (await Recorder.getState()).state;
  recorderState.value = current;
  if (current !== 'idle') throw new Error(`Recorder ${current}：禁止修改錄音中的 WAV。`);
}
async function ensureHistory() {
  try { await Filesystem.mkdir({ path: folder, directory: Directory.Data, recursive: true }); }
  catch (cause) {
    const stat = await Filesystem.stat({ path: folder, directory: Directory.Data });
    if (stat.type !== 'directory') throw cause;
  }
}
async function refreshAll() {
  if (!Capacitor.isNativePlatform()) return;
  error.value = '';
  try { recorderState.value = (await Recorder.getState()).state; }
  catch (cause) { recorderState.value = 'unknown'; error.value = `Recorder 狀態無法確認：${String(cause)}`; }
  try {
    const updated = await inspectRecorderCacheInbox(cacheFS);
    inbox.files.splice(0, inbox.files.length, ...updated.files);
    inbox.errors.splice(0, inbox.errors.length, ...updated.errors);
    await ensureHistory();
    const entries = await Filesystem.readdir({ path: folder, directory: Directory.Data });
    history.value = await Promise.all(entries.files
      .filter((file) => file.type === 'file' && file.name.toLowerCase().endsWith('.wav'))
      .map(async (file) => ({ name: file.name, url: Capacitor.convertFileSrc((await Filesystem.getUri({
        path: `${folder}/${file.name}`, directory: Directory.Data
      })).uri) })));
  } catch (cause) { error.value = String(cause); }
}
function matchingFreshFile(wav: PreviousWav, files: PreviousWav[]): PreviousWav {
  const actual = files.find((entry) => entry.name === wav.name);
  if (!actual || actual.uri !== wav.uri || actual.size !== wav.size) {
    throw new Error('Cache 檔案已變更；請重新整理後操作。');
  }
  return actual;
}
async function save(wav: PreviousWav) {
  if (busy.value) return;
  busy.value = true; error.value = '';
  try {
    await serializeCacheOperation(async () => {
      await ensureIdle();
      const latest = await inspectRecorderCacheInbox(cacheFS);
      const current = matchingFreshFile(wav, latest.files);
      if (current.status !== 'valid') throw new Error(`${wav.name} 無效，禁止保存：${current.detail}`);
      await ensureHistory();
      const existing = await Filesystem.readdir({ path: folder, directory: Directory.Data });
      if (existing.files.some((file) => file.name === wav.name)) throw new Error('歷史已有同名錄音，未覆蓋。');
      await keepRecorderWav(cacheFS, current, `${folder}/${current.name}`, Directory.Data);
    });
    await refreshAll();
  } catch (cause) { error.value = String(cause); }
  finally { busy.value = false; }
}
async function discard(wav: PreviousWav) {
  if (busy.value || !window.confirm(`確定永久捨棄 ${wav.name}？此動作無法復原。`)) return;
  busy.value = true; error.value = '';
  try {
    await serializeCacheOperation(async () => {
      await ensureIdle();
      const latest = await inspectRecorderCacheInbox(cacheFS);
      matchingFreshFile(wav, latest.files);
      await Filesystem.deleteFile({ path: `recorder/${wav.name}`, directory: Directory.Cache });
    });
    await refreshAll();
  } catch (cause) { error.value = String(cause); }
  finally { busy.value = false; }
}
onMounted(() => { void refreshAll(); });
onIonViewWillEnter(() => { void refreshAll(); });
</script>
<style scoped>
.controls { display:flex; flex-wrap:wrap; gap:8px; }
.error { color:var(--ion-color-danger); }
.notice { color:var(--ion-color-warning-shade); }
</style>
