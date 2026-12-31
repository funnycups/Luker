# Vendored Image Codec Sources

Offline-reproducible third-party image codec sources for `native-core/src/image/`:

- **libspng** (`libspng/`)
  - Version: `0.7.4` (`v0.7.4.tar.gz`)
  - Tarball SHA-256: `47ec02be6c0a6323044600a9221b049f63e1953faf816903e7383d4dc4234487`
  - License: BSD 2-Clause (see `libspng/LICENSE`)
  - Linked statically (`SPNG_STATIC=1`) against vendored `zlib` (`Z_PREFIX=1`) for PNG decode/encode, with strict `chunk_cache_limit` enforcement in `spng__inflate_stream`.
- **libwebp codec subset** (`libwebp/`)
  - Version: `1.5.0` (`libwebp-1.5.0.tar.gz`)
  - Tarball SHA-256: `7d6fab70cf844bf6769077bd5d7a74893f8ffd4dfb42861745750c63c2a5c92c`
  - License: BSD 3-Clause (see `libwebp/COPYING`)
  - Subset included: `src/dec/`, `src/enc/`, `sharpyuv/`, `src/utils/` (decode + encode common), `src/dsp/` (decode + encode common + NEON + SSE2 + SSE4.1), and public headers under `src/webp/`.
- **stb** (`stb_image.h`, `stb_image_write.h`, `stb_image_resize2.h`)
  - Upstream commit: `21866938dc8288aec83f31bb02e655a0d3847cd7` (`nothings/stb`)
  - License: Dual-licensed MIT / Public Domain (see bottom of each header)
  - SHA-256:
    - `stb_image.h`: `dfc2aadda6295f67f677587773f25e5bf8c8ad427ed0db7c518525c91e72e020`
    - `stb_image_write.h`: `d2cdad6d9bcbbdf7bb4a7bc659b5ea6dc06ebcb47cc59a16aa90089fc2e3d03f`
    - `stb_image_resize2.h`: `771c1eb7193fe0682f7cadd6040e906ce625d32cba311e2274c6b09a2875179e`
  - `stb_image.h` is compiled with `STBI_NO_PNG` for JPEG, BMP, and GIF decoding; `stb_image_write.h` handles JPEG encoding; `stb_image_resize2.h` handles image resizing.
