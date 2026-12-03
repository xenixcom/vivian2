package io.labx.minitools.probe;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Bundle;
import android.widget.TextView;
import java.io.File;
import java.io.FileOutputStream;
import java.io.FileWriter;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.time.Instant;

/** Standalone device probe, NOT the Recorder plugin. Debug-only; writes one test WAV + event log. */
public final class MainActivity extends Activity {
    private final Object logLock = new Object();
    private volatile boolean recording = false;
    private Thread recorderThread;
    private File directory;

    private void event(String message) {
        synchronized (logLock) {
            try (FileWriter out = new FileWriter(new File(directory, "events.txt"), true)) {
                out.write(Instant.now() + "\t" + message + "\n");
            } catch (Exception e) { android.util.Log.e("MiniTest", "event write", e); }
        }
    }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        directory = new File(getFilesDir(), "minitest");
        if (!directory.isDirectory() && !directory.mkdirs()) throw new IllegalStateException("Cannot make minitest directory");
        TextView text = new TextView(this);
        text.setText("Mini Audio Probe — test fixture only");
        text.setTextSize(20f);
        setContentView(text);
        event("created pid=" + android.os.Process.myPid());
        if (isStop(getIntent())) { event("stop_requested"); return; }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) startCapture();
        else requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 1);
    }

    @Override public void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (isStop(intent)) { event("stop_requested"); recording = false; }
    }
    private boolean isStop(Intent intent) { return intent != null && intent.getData() != null && "minitest".equals(intent.getData().getScheme()) && "stop".equals(intent.getData().getHost()); }

    @Override public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        super.onRequestPermissionsResult(code, perms, results);
        boolean granted = code == 1 && results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED;
        event(granted ? "permission_granted" : "permission_denied");
        if (granted) startCapture();
    }

    @Override protected void onStart() { super.onStart(); if(directory!=null)event("foreground_start"); }
    @Override protected void onResume() { super.onResume(); if(directory!=null)event("foreground_resume"); }
    @Override protected void onPause() { if(directory!=null)event("foreground_pause"); super.onPause(); }
    @Override protected void onStop() { if(directory!=null)event("background_stop"); super.onStop(); }
    @Override protected void onDestroy() { recording = false; if(directory!=null)event("destroyed"); super.onDestroy(); }

    private synchronized void startCapture() {
        if (recorderThread != null) return;
        recording = true;
        recorderThread = new Thread(this::capture, "mini-mic-probe");
        recorderThread.start();
    }

    private static void le16(RandomAccessFile f, int value) throws Exception {
        f.write(value & 255); f.write((value >>> 8) & 255);
    }
    private static void le32(RandomAccessFile f, long value) throws Exception {
        for (int i = 0; i < 4; i++) f.write((int)(value >>> (8 * i)) & 255);
    }
    private static void header(RandomAccessFile f, long dataSize, int rate) throws Exception {
        f.seek(0); f.write("RIFF".getBytes(StandardCharsets.US_ASCII)); le32(f, 36 + dataSize);
        f.write("WAVEfmt ".getBytes(StandardCharsets.US_ASCII)); le32(f,16); le16(f,1); le16(f,1);
        le32(f,rate); le32(f,rate * 2); le16(f,2); le16(f,16);
        f.write("data".getBytes(StandardCharsets.US_ASCII)); le32(f,dataSize);
    }
    private void capture() {
        final int rate = 48000;
        AudioRecord audio = null;
        long size = 0;
        try {
            int min = AudioRecord.getMinBufferSize(rate,AudioFormat.CHANNEL_IN_MONO,AudioFormat.ENCODING_PCM_16BIT);
            if (min <= 0) throw new IllegalStateException("getMinBufferSize=" + min);
            audio = new AudioRecord(MediaRecorder.AudioSource.MIC, rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(min * 2,8192));
            if (audio.getState()!=AudioRecord.STATE_INITIALIZED) throw new IllegalStateException("AudioRecord not initialized");
            byte[] buf = new byte[4096];
            try (RandomAccessFile file = new RandomAccessFile(new File(directory,"capture.wav"),"rw")) {
                file.setLength(0); header(file,0,rate);
                audio.startRecording(); event("capture_started rate=" + audio.getSampleRate());
                long deadline=System.currentTimeMillis()+25000;
                while (recording && System.currentTimeMillis() < deadline) {
                    int n=audio.read(buf,0,buf.length);
                    if(n>0) {file.write(buf,0,n);size+=n;}
                    else if(n<0) {event("capture_read_error code=" + n);break;}
                }
                recording=false;
                audio.stop();
                header(file,size,rate);
                file.getFD().sync();
            }
            event("capture_finished bytes=" + size);
        } catch(Exception e) {
            event("capture_error " + e.getClass().getSimpleName() + " " + e.getMessage());
        } finally {
            recording=false;
            if(audio!=null)audio.release();
        }
    }
}
