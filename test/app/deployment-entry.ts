// Deployment-only Vite entry. No Recorder API, A-01 events or requests.
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';

const revision = 'VIVIAN_DEPLOY_REV_A';
const nonce = crypto.randomUUID();
const started = Date.now();
let sequence = 0;
async function publish() {
  await Filesystem.writeFile({
    directory: Directory.Data,
    path: 'vivian-deployment/evidence.json',
    data: JSON.stringify({ revision, nonce, started, sequence: ++sequence }),
    encoding: Encoding.UTF8,
    recursive: true,
  });
}
async function run() {
  for (;;) {
    await publish();
    await new Promise<void>(resolve => setTimeout(resolve, 2000));
  }
}
void run().catch(error => console.error('VIVIAN_DEPLOY_EVIDENCE_ERROR', error));
