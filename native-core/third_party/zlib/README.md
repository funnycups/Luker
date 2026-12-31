# Vendored zlib Sources

Offline-reproducible third-party `zlib` core sources for `native-core`:

- **zlib** `1.3.1` (`zlib-1.3.1.tar.gz`)
  - Official tarball SHA-256: `9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23`
  - License: zlib License (see `LICENSE`)
  - Subset included: core deflate/inflate/CRC32/Adler32 C sources and headers (`adler32.c`, `compress.c`, `crc32.c`, `deflate.c`, `infback.c`, `inffast.c`, `inflate.c`, `inftrees.c`, `trees.c`, `uncompr.c`, `zutil.c` and corresponding headers; `gz*` stdio wrappers omitted).
  - Compiled with `-DZ_PREFIX` and hidden symbol visibility so internal symbols never collide with host or embedded `libnode` `libz` exports.
