# VideoSave Store and Registry Submission Kit

Review the current platform requirements and use the package prepared for each channel. A package can be ready for review before its store listing is public.

## Browser store candidates

Use the separate VideoSave Commons package for Microsoft Edge Add-ons, Chrome Web Store, and desktop AMO. It saves user-selected original WebM and Ogg files from Wikimedia Commons. The [listing guide](edition/LISTING.md) includes the permission disclosure, source archive, test fixture, and listing copy. Its [privacy policy](edition/PRIVACY.md) applies to the store package. Submit the Chromium ZIP to Edge or Chrome and the Firefox ZIP and matching source ZIP to AMO. The full VideoSave release ZIPs are for direct installation. Firefox Android remains a separate developer build.

## WinGet, Scoop and Homebrew

1. Match the version and SHA-256 to the published release. The WinGet submission uses the three manifests under `packaging/winget/setup/` and the published `Setup.exe`. Run `winget validate --manifest packaging/winget/setup` before submitting.
2. The portable ZIP reference preserves the exact `VideoSave-<version>\Start VideoSave.cmd` path for direct ZIP users. WinGet rejects `.cmd` as a nested installer.
3. Scoop uses `VideoSave-<version>.zip`, and Homebrew uses `VideoSave-<version>-unix.tar.gz`. Validate installation and removal independently before submitting to a bucket or tap.

## Official MCP Registry

The [MCP bundle guide](../mcp-registry/README.md) covers the standalone stdio package, Registry validation, and publication using GitHub OIDC.
