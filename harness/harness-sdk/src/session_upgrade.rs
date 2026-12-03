// Executable hashes from the published beta.3 and beta.5 runtime packages.
// The legacy check also requires the exact old bundle, tools and policies.
pub(super) const PUBLISHED_EXECUTABLE_DIGESTS: &[&str] = &[
    // beta.3 (also used by the beta.4 TypeScript SDK)
    "cd8adb0a6a4ad01d2a9a4d60c5ea562b3923058d33b60ef8bc52dda79c4c9d6c", // darwin-arm64
    "d5220e0df6f7150743bebda5f67c055dcd76c5190051e477b9b1229d45ebff4b", // darwin-x64
    "9aebb09e1ffe3bb8510e57099280cf54174323554b20dff0ac7da280b6ef09db", // linux-arm64
    "b07d67307f31ebe58f4c97e7a67503baa92980f7efe206048e7d5a3502227dba", // linux-x64
    "ce07fa79d351d9ec65a546aae4f98b34cffdb66e1b78a7a46b156865de9700c6", // win32-arm64
    "f88905ffc0ef6df32abc17b845821f7cf761762368277c3efaa57b6aa0a64620", // win32-x64
    // beta.5
    "88e935bc378b5aeffebda366057830432cff7d880571f7e9f4c5559c3e07708a", // darwin-arm64
    "c8727bb854e213679f09ee7a683b4d0622e0681b814bf947ab1165173cde6f6a", // darwin-x64
    "183dbf0377271986229efe7dabbc0734c7eb964374f5b2bf8d1176f195436129", // linux-arm64
    "28de43495596f9b6dd24393997a7161896bd614487c8f1db40dc1f3bfc0aa8d2", // linux-x64
    "7eb896a19cd5f150d273ef9bdce285b071e69bab556624c254b87b15c1ce1c30", // win32-arm64
    "bcf9e80b8248bcb1b9ea9ad141ec4359b8669f32121f51ecf02ae25e648a1664", // win32-x64
];
