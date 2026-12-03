import { registerPlugin } from '@capacitor/core';

import type { RecorderPlugin } from './definitions';

export * from './definitions';
export const Recorder = registerPlugin<RecorderPlugin>('Recorder');
