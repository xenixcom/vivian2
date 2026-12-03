import { IonicVue } from '@ionic/vue';
import { Capacitor } from '@capacitor/core';
import { Filesystem } from '@capacitor/filesystem';
import { createApp, reactive } from 'vue';

import App from './App.vue';
import router from './router';
// TODO(CLEANUP): 疑似舊 Test 遺留；目前 History 依賴此模組，暫保留。
import { inspectRecorderCacheInbox, type CacheFilesystem } from './recorder/recorderCacheInbox';

import '@ionic/vue/css/core.css';
import '@ionic/vue/css/normalize.css';
import '@ionic/vue/css/structure.css';
import '@ionic/vue/css/typography.css';
import '@ionic/vue/css/padding.css';
import '@ionic/vue/css/float-elements.css';
import '@ionic/vue/css/text-alignment.css';
import '@ionic/vue/css/text-transformation.css';
import '@ionic/vue/css/flex-utils.css';
import '@ionic/vue/css/display.css';
import '@ionic/vue/css/palettes/dark.system.css';
import './theme/variables.css';

const app = createApp(App).use(IonicVue).use(router);

router.isReady().then(async () => {
  // TODO(CLEANUP): 待確認 Cache Inbox 初始化、provide 與事件通知是否仍有必要。
  // List candidate WAVs without changing them.
  // Share a *reactive* inbox so History actions unblock the next Start.
  const inbox = reactive(Capacitor.isNativePlatform()
    ? await inspectRecorderCacheInbox(Filesystem as unknown as CacheFilesystem)
    : { files: [], errors: [] });
  app.provide('vivianRecorderCacheInbox', inbox);
  app.mount('#app');
  if (inbox.files.length || inbox.errors.length) {
    window.dispatchEvent(new CustomEvent('vivian-recorder-cache', { detail: inbox }));
  }
});
