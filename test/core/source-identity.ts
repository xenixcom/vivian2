// Shared source identity inventory. Product-specific test cases retain their own hashes.
export const sourceIdentityFiles=[
  'run.ts','core/source-identity.ts','core/config.ts','core/version.ts','core/session.ts',
  'core/tests.ts','core/commands.ts','core/audio.ts','core/host-audio.ts',
  'core/system-health/diagnosis.mjs','core/system-health/observation.mjs',
  'core/system-health/minitest.mjs','core/system-health/minitest-native.mjs',
  'core/linux-host-audio.mjs','core/linux-audio-resources.mjs',
  'core/experimental/linux-live-audio-identity.mjs','core/experimental/linux-owner-record.mjs',
  'core/session-lock.ts','core/session-lock.swift','test-api.ts','test.config.json',
  'core/audio-diagnostics.swift','core/assets/tone.wav','package.json','package-lock.json',
  'core/test-app/android/build.gradle','core/test-app/android/settings.gradle',
  'core/test-app/android/app/build.gradle','core/test-app/android/app/src/main/AndroidManifest.xml',
  'core/test-app/android/app/src/main/java/io/labx/minitools/probe/MainActivity.java',
  'core/test-app/ios/App/AppDelegate.swift','core/test-app/ios/Info.plist',
  'core/test-app/ios/MiniTestApp.xcodeproj/project.pbxproj',
  'core/test-app/ios/MiniTestApp.xcodeproj/xcshareddata/xcschemes/MiniTestApp.xcscheme',
] as const;
