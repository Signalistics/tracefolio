# Third-party notices

TraceFolio (code name `folio`) is licensed under the MIT License (see `LICENSE`). This file lists the
packages it depends on, their licences, and the programs it runs but does not ship.

## What the 0.1 release contains

Release 0.1 is source only. It ships TraceFolio's own files and no `node_modules`: `bun install` fetches
the packages below from the npm registry, under their own licences. No compiled binary is
distributed (`bun run build:cli` builds one locally).

What TraceFolio serves to browsers is its own code. The page runtime is bundled from TraceFolio's own files
(`runtime/src`, and shared rules from `src/domain` and `src/ui`) with no package in it, the viewer and
gallery (`src/ui/`) use no library, the fonts are the system's, and the icon is TraceFolio's own SVG. The CDN mirror ships nothing: a running TraceFolio fetches
only what a published page names, at publish time.

## Direct dependencies

Each licence was read from the package's own `package.json` and licence file.

| Package | Version | Licence | Where TraceFolio uses it |
|---|---|---|---|
| `dompurify` | 3.5.0 | MPL-2.0 OR Apache-2.0; TraceFolio uses it under **Apache-2.0** | server: cleaning uploaded SVG files (`src/domain/assets.ts`) |
| `jsdom` | 31.0.1 | MIT | server: the DOM DOMPurify works on (`src/domain/assets.ts`) |
| `fflate` | 0.8.3 | MIT | server: zip bundles and Markdown exports (`src/export/bundle.ts`, `src/export/markdown.ts`) |
| `turndown` | 7.2.5 | MIT | server: HTML to Markdown for exports (`src/export/markdown.ts`) |
| `turndown-plugin-gfm` | 1.0.2 | MIT | server: tables and other GitHub-flavoured Markdown in exports (`src/export/markdown.ts`) |
| `puppeteer-core` | 25.18.1 | Apache-2.0 | server: driving headless Chrome for PDF, PNG and Markdown exports (`src/export/render.ts`); also the browser tests (`tests/e2e/`) |
| `marked` | 18.2.1 | MIT (with a BSD-3-Clause notice for the original Markdown) | CLI (`src/cli/importclaude.ts`) and server Docs/DOCX rendering (`src/domain/types/docs.ts`, `src/export/office.ts`) |
| `docx` | 9.16.2 | MIT | server: Word (.docx) export (`src/export/office.ts`) |
| `pptxgenjs` | 4.0.1 | MIT | server: PowerPoint (.pptx) export (`src/export/office.ts`) |
| `exceljs` | 4.4.0 | MIT | server: Excel (.xlsx) export (`src/export/office.ts`) |
| `@modelcontextprotocol/sdk` | 1.32.2 | MIT | CLI: `folio mcp`, the MCP server for agents (`src/cli/mcp.ts`, `src/cli/folio.ts`); bundled into the compiled `folio` binary (with the packages listed below) |
| `zod` | 4.6.7 | MIT | CLI: the input schemas of the `folio mcp` tools (`src/cli/mcp.ts`); a required peer of the MCP SDK |
| `typescript` | 7.0.2 | Apache-2.0 | development only: `bun run typecheck` |
| `@types/bun` | 1.4.5 | MIT | development only: type declarations |
| `@types/jsdom` | 30.0.0 | MIT | development only: type declarations |
| `@types/turndown` | 5.0.6 | MIT | development only: type declarations |

### Packages the MCP SDK brings into the compiled `folio` binary

`bun run build:cli` bundles `@modelcontextprotocol/sdk` and `zod` into the one `folio` binary, together with
the packages the SDK's client and server code load from them. These were read from the bundle's
`node_modules/<package>` paths (the SDK also installs `express` and its dependencies, which the CLI does not
load), with each licence from the package's own `package.json` and licence file:

| Package | Version | Licence | Copyright |
|---|---|---|---|
| `ajv` | 8.20.0 | MIT | 2015-2021 Evgeny Poberezkin |
| `ajv-formats` | 3.0.1 | MIT | 2020 Evgeny Poberezkin |
| `fast-deep-equal` | 3.1.3 | MIT | 2017 Evgeny Poberezkin |
| `json-schema-traverse` | 1.0.0 | MIT | 2017 Evgeny Poberezkin |
| `fast-uri` | 3.1.9 | BSD-3-Clause | 2011-2021 Gary Court; 2021-present The Fastify team |
| `zod-to-json-schema` | 3.25.2 | ISC | 2020 Stefan Terdell |

### Copyright lines

From each package's licence file:

- `dompurify`: Dr.-Ing. Mario Heiderich, Cure53 (named as author in its `package.json`; its LICENSE
  file holds the Apache-2.0 and MPL-2.0 texts without a copyright line). It has no NOTICE file.
- `jsdom`: Copyright (c) 2010 Elijah Insua, with material from Guillaume Lebas (cdoublev/css),
  Roman Dvornov (CSSTree), the World Wide Web Consortium (webref) and Mathias Bynens (node-unicode).
  Its `LICENSE.txt` also carries the W3C Software and Document License and the Unicode licence for
  data it includes.
- `fflate`: Copyright (c) 2026 Arjun Barrett.
- `turndown` and `turndown-plugin-gfm`: Copyright (c) 2017 Dom Christie.
- `marked`: Copyright (c) 2018+, MarkedJS; Copyright (c) 2011-2018, Christopher Jeffrey. Its LICENSE
  also holds Markdown's own licence: Copyright (c) 2004, John Gruber, BSD-3-Clause terms.
- `docx`: Copyright (c) 2016 Dolan.
- `pptxgenjs`: Copyright (c) 2015-2022 Brent Ely.
- `exceljs`: Copyright (c) 2014-2019 Guyon Roche.
- `@modelcontextprotocol/sdk`: Copyright (c) 2024 Anthropic, PBC.
- `zod`: Copyright (c) 2025 Colin McDonnell.
- `puppeteer-core`: The Chromium Authors (named as author in its `package.json`). The package has no
  LICENSE or NOTICE file of its own.
- `typescript`: Microsoft Corp. It has a `NOTICE.txt` for third-party material it includes; that
  notice travels with TypeScript, which TraceFolio only runs during development and never distributes.
- `@types/bun`, `@types/jsdom`, `@types/turndown`: Copyright (c) Microsoft Corporation.

### Code bundled inside `puppeteer-core`

`puppeteer-core` carries copies of four libraries in `lib/third_party/`, each with its licence at the
top of the file:

| Library | Version (from puppeteer-core's `package.json`) | Licence | Copyright |
|---|---|---|---|
| rxjs | ^7.8.2 | Apache-2.0 | Google, Inc., Netflix, Inc., Microsoft Corp. and contributors (2015-2018); bundled with its tslib helpers (the file marks them only by path; tslib's licence, 0BSD from Microsoft, is from general knowledge) |
| mitt | 3.0.1 | MIT | 2021 Jason Miller |
| parsel-js | 1.2.3 | MIT | 2020 Lea Verou |
| urlpattern-polyfill | 10.1.0 | MIT | 2020 Intel Corporation |

## Everything installed

`bun install` puts 157 packages at the top of `node_modules` (`bun.lock` has 184 entries; the others are
TypeScript's builds for other platforms, Apache-2.0, development only, and a few copies nested under other
packages). Of the 157:

- MIT: 128.
- Apache-2.0: 7 (`puppeteer-core`, `@puppeteer/browsers`, `chromium-bidi`, `webdriver-bidi-protocol`,
  `xml-name-validator`, `typescript` and its platform build).
- MPL-2.0 OR Apache-2.0: 1 (`dompurify`, taken as Apache-2.0).
- BSD-3-Clause: 4 (`devtools-protocol`, `tough-cookie`, `fast-uri`, `qs`).
- BSD-2-Clause: 4 (`@mixmark-io/domino`, `entities`, `webidl-conversions`, `json-schema-typed`).
- ISC: 12 (`cliui`, `get-caller-file`, `inherits`, `isexe`, `once`, `saxes`, `setprototypeof`, `which`, `wrappy`,
  `y18n`, `yargs-parser`, `zod-to-json-schema`).
- Blue Oak Model License 1.0.0: 1 (`lru-cache`).

None is GPL, LGPL, AGPL or unlicensed. All of them can be used by an MIT project.

A release that ships these packages or a compiled binary (rather than this source-only one) must also
reproduce the BSD-2-Clause, BSD-3-Clause, ISC and Blue Oak licence texts of the packages above, and the
Markdown notice (John Gruber, BSD-3-Clause) inside `marked`'s licence.

## Programs TraceFolio runs but does not ship

| Program | Licence | What for |
|---|---|---|
| Bun | MIT | runs TraceFolio (tested on 1.3.14) |
| Google Chrome or Chromium | Chrome: proprietary; Chromium: BSD-3-Clause | PDF, PNG and Markdown exports; optional |
| ffmpeg and ffprobe | LGPL-2.1 or GPL, depending on the build | a poster and a quick remux for uploaded video, run as separate programs; optional |
| sqlite3 | public domain | `examples/backup.sh` |
| rsync | GPL-3.0 | `examples/backup.sh` |

## MIT License text

The MIT packages above are licensed under these terms, with the copyright lines listed for each:

```
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Apache License 2.0 text

`dompurify` (as TraceFolio uses it), `puppeteer-core`, the rxjs copy inside it, `typescript` and the other
Apache-2.0 packages listed above are licensed under these terms:

```
                              Apache License
                        Version 2.0, January 2004
                     http://www.apache.org/licenses/

TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

1. Definitions.

   "License" shall mean the terms and conditions for use, reproduction,
   and distribution as defined by Sections 1 through 9 of this document.

   "Licensor" shall mean the copyright owner or entity authorized by
   the copyright owner that is granting the License.

   "Legal Entity" shall mean the union of the acting entity and all
   other entities that control, are controlled by, or are under common
   control with that entity. For the purposes of this definition,
   "control" means (i) the power, direct or indirect, to cause the
   direction or management of such entity, whether by contract or
   otherwise, or (ii) ownership of fifty percent (50%) or more of the
   outstanding shares, or (iii) beneficial ownership of such entity.

   "You" (or "Your") shall mean an individual or Legal Entity
   exercising permissions granted by this License.

   "Source" form shall mean the preferred form for making modifications,
   including but not limited to software source code, documentation
   source, and configuration files.

   "Object" form shall mean any form resulting from mechanical
   transformation or translation of a Source form, including but
   not limited to compiled object code, generated documentation,
   and conversions to other media types.

   "Work" shall mean the work of authorship, whether in Source or
   Object form, made available under the License, as indicated by a
   copyright notice that is included in or attached to the work
   (an example is provided in the Appendix below).

   "Derivative Works" shall mean any work, whether in Source or Object
   form, that is based on (or derived from) the Work and for which the
   editorial revisions, annotations, elaborations, or other modifications
   represent, as a whole, an original work of authorship. For the purposes
   of this License, Derivative Works shall not include works that remain
   separable from, or merely link (or bind by name) to the interfaces of,
   the Work and Derivative Works thereof.

   "Contribution" shall mean any work of authorship, including
   the original version of the Work and any modifications or additions
   to that Work or Derivative Works thereof, that is intentionally
   submitted to Licensor for inclusion in the Work by the copyright owner
   or by an individual or Legal Entity authorized to submit on behalf of
   the copyright owner. For the purposes of this definition, "submitted"
   means any form of electronic, verbal, or written communication sent
   to the Licensor or its representatives, including but not limited to
   communication on electronic mailing lists, source code control systems,
   and issue tracking systems that are managed by, or on behalf of, the
   Licensor for the purpose of discussing and improving the Work, but
   excluding communication that is conspicuously marked or otherwise
   designated in writing by the copyright owner as "Not a Contribution."

   "Contributor" shall mean Licensor and any individual or Legal Entity
   on behalf of whom a Contribution has been received by Licensor and
   subsequently incorporated within the Work.

2. Grant of Copyright License. Subject to the terms and conditions of
   this License, each Contributor hereby grants to You a perpetual,
   worldwide, non-exclusive, no-charge, royalty-free, irrevocable
   copyright license to reproduce, prepare Derivative Works of,
   publicly display, publicly perform, sublicense, and distribute the
   Work and such Derivative Works in Source or Object form.

3. Grant of Patent License. Subject to the terms and conditions of
   this License, each Contributor hereby grants to You a perpetual,
   worldwide, non-exclusive, no-charge, royalty-free, irrevocable
   (except as stated in this section) patent license to make, have made,
   use, offer to sell, sell, import, and otherwise transfer the Work,
   where such license applies only to those patent claims licensable
   by such Contributor that are necessarily infringed by their
   Contribution(s) alone or by combination of their Contribution(s)
   with the Work to which such Contribution(s) was submitted. If You
   institute patent litigation against any entity (including a
   cross-claim or counterclaim in a lawsuit) alleging that the Work
   or a Contribution incorporated within the Work constitutes direct
   or contributory patent infringement, then any patent licenses
   granted to You under this License for that Work shall terminate
   as of the date such litigation is filed.

4. Redistribution. You may reproduce and distribute copies of the
   Work or Derivative Works thereof in any medium, with or without
   modifications, and in Source or Object form, provided that You
   meet the following conditions:

   (a) You must give any other recipients of the Work or
       Derivative Works a copy of this License; and

   (b) You must cause any modified files to carry prominent notices
       stating that You changed the files; and

   (c) You must retain, in the Source form of any Derivative Works
       that You distribute, all copyright, patent, trademark, and
       attribution notices from the Source form of the Work,
       excluding those notices that do not pertain to any part of
       the Derivative Works; and

   (d) If the Work includes a "NOTICE" text file as part of its
       distribution, then any Derivative Works that You distribute must
       include a readable copy of the attribution notices contained
       within such NOTICE file, excluding those notices that do not
       pertain to any part of the Derivative Works, in at least one
       of the following places: within a NOTICE text file distributed
       as part of the Derivative Works; within the Source form or
       documentation, if provided along with the Derivative Works; or,
       within a display generated by the Derivative Works, if and
       wherever such third-party notices normally appear. The contents
       of the NOTICE file are for informational purposes only and
       do not modify the License. You may add Your own attribution
       notices within Derivative Works that You distribute, alongside
       or as an addendum to the NOTICE text from the Work, provided
       that such additional attribution notices cannot be construed
       as modifying the License.

   You may add Your own copyright statement to Your modifications and
   may provide additional or different license terms and conditions
   for use, reproduction, or distribution of Your modifications, or
   for any such Derivative Works as a whole, provided Your use,
   reproduction, and distribution of the Work otherwise complies with
   the conditions stated in this License.

5. Submission of Contributions. Unless You explicitly state otherwise,
   any Contribution intentionally submitted for inclusion in the Work
   by You to the Licensor shall be under the terms and conditions of
   this License, without any additional terms or conditions.
   Notwithstanding the above, nothing herein shall supersede or modify
   the terms of any separate license agreement you may have executed
   with Licensor regarding such Contributions.

6. Trademarks. This License does not grant permission to use the trade
   names, trademarks, service marks, or product names of the Licensor,
   except as required for reasonable and customary use in describing the
   origin of the Work and reproducing the content of the NOTICE file.

7. Disclaimer of Warranty. Unless required by applicable law or
   agreed to in writing, Licensor provides the Work (and each
   Contributor provides its Contributions) on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
   implied, including, without limitation, any warranties or conditions
   of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
   PARTICULAR PURPOSE. You are solely responsible for determining the
   appropriateness of using or redistributing the Work and assume any
   risks associated with Your exercise of permissions under this License.

8. Limitation of Liability. In no event and under no legal theory,
   whether in tort (including negligence), contract, or otherwise,
   unless required by applicable law (such as deliberate and grossly
   negligent acts) or agreed to in writing, shall any Contributor be
   liable to You for damages, including any direct, indirect, special,
   incidental, or consequential damages of any character arising as a
   result of this License or out of the use or inability to use the
   Work (including but not limited to damages for loss of goodwill,
   work stoppage, computer failure or malfunction, or any and all
   other commercial damages or losses), even if such Contributor
   has been advised of the possibility of such damages.

9. Accepting Warranty or Additional Liability. While redistributing
   the Work or Derivative Works thereof, You may choose to offer,
   and charge a fee for, acceptance of support, warranty, indemnity,
   or other liability obligations and/or rights consistent with this
   License. However, in accepting such obligations, You may act only
   on Your own behalf and on Your sole responsibility, not on behalf
   of any other Contributor, and only if You agree to indemnify,
   defend, and hold each Contributor harmless for any liability
   incurred by, or claims asserted against, such Contributor by reason
   of your accepting any such warranty or additional liability.

END OF TERMS AND CONDITIONS
```
