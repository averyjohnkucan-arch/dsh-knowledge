# DeepSeek Harness compatibility

Knowledge 1.4.1 declares DSH 0.2.2-rc.4, 0.2.2-rc.5 and 0.2.3-alpha.3. RC5 uses Cordis 4.1 and the alpha uses Cordis 4.2 alpha. Both use the published plugin bundle. Use Node.js 24.22.3 for a shared Linux x64 baseline. [Restore and test matrix](docs/restore-and-handoff.md)

# DSH compatibility — 0.5.27

Reviewed on November 14, 2026 against DSH **0.2.2-rc.1**, Cordis **4.1.0** and Schemastery **3.19.0**. Dependency declarations and lockfiles target the current host instead of pulling in the older DSH/Cordis API generation.

Pinned Zod 4.4.3 to match storage-domain schemas and declared external host services as peers. Migrated integration dispatch to native batches and storage fixtures to deleteMany. Normalized worker error values, rebuilt shipped artifacts and removed a retired, unused client module dependency.

DSH 0.2.2 declares Node 24.9 or newer. Compatibility checks cover the existing Node 22.22 installation as well as an isolated Node 24 runtime; the user’s system runtime was not changed. CI uses Node 24. Model servers, CUDA kernels and optional large model downloads are outside this source/API compatibility check; request serialization and scheduler tests use controlled local fixtures where appropriate.

The GitHub update does not replace an already-installed plugin automatically. Update the plugin through DSH to use this release, preserving its saved settings and model profiles.
