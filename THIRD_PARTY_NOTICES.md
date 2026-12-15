# Third-Party Notices

Task Node distributes npm dependencies identified exactly by `package-lock.json`.
The release SBOM is generated from that lockfile in both CycloneDX and SPDX
formats. `npm run dependency-license-check` fails when a dependency has missing
or unreviewed license metadata.

The reviewed dependency license families are 0BSD, Apache-2.0, BSD-2-Clause,
BSD-3-Clause, CC-BY-4.0, CC0-1.0, ISC, LGPL-3.0-or-later, MIT, MPL-2.0,
Python-2.0, and Unlicense, including the compound expressions recorded in the
lockfile.

Important distribution obligations include:

- `sharp` platform packages distribute libvips under LGPL-3.0-or-later; the
  corresponding package source, license, and relinking rights must remain
  available in distributed images.
- `lightningcss`/`axe-core` packages use MPL-2.0; modifications to covered files
  must remain available under MPL-2.0.
- `caniuse-lite` includes CC-BY-4.0 data and requires attribution.

This summary is not a replacement for the license texts shipped in dependency
packages or the exact release SBOM. The public candidate must retain those
files and archive both SBOM outputs with the image provenance record.

Non-code project assets are separately enumerated and hashed in
`provenance/assets.json`; project marks remain governed by `TRADEMARKS.md`.

## Component manifest checker

The checker, its upstream test suite and the KPI contract come from
postfiatorg/postfiatl1v2 at commit `19d6de1ee57d0e373f4ec3d6527b7abdc6e96a8b`.
They are used here under the MIT option of its dual license.

Copyright (c) PostFiat contributors

MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to use,
copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the
Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
