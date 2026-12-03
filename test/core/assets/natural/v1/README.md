# Vivian natural audio v1

User-provided music excerpts for private engineering tests. Redistribution rights have not been established. Do not commit audio bytes to public repositories or public artifacts.

All excerpts are exact 6-second stereo PCM16 44100 Hz frame slices of test.wav. See manifest.json for source identity, boundaries and checksums. No signal processing applied. Keep this set immutable; create a new dataset version for changes. The labels are based on measured acoustic characteristics, not an identification of song sections.

Intended local location: test/core/assets/natural/v1/ (extract archive contents there). Keep tone.wav unchanged. Use matching excerpts for positive controls and different excerpts for candidate negative controls; clips from the same song can share content, so distinct excerpts are not guaranteed to be perceptually unrelated. Do not compare stereo to mono without explicitly defining channel mapping.
