# Changelog

## [0.11.0](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.10.0...agent-hands-v0.11.0) (2026-12-25)


### ⚠ BREAKING CHANGES

* give the user's Chrome every action private browsers have ([#75](https://github.com/zm2231/agent-hands/issues/75))

### Features

* check a page's accessibility and loading speed ([#87](https://github.com/zm2231/agent-hands/issues/87)) ([15df51c](https://github.com/zm2231/agent-hands/commit/15df51cd5ba32dd2cbc7b22d14b05f69839599ca))
* compare a screenshot with an earlier one ([#83](https://github.com/zm2231/agent-hands/issues/83)) ([3ffd746](https://github.com/zm2231/agent-hands/commit/3ffd7460f8f1aa0e3a351ab67dd07890dfb6e50b))
* film a few seconds of a page as one picture ([#86](https://github.com/zm2231/agent-hands/issues/86)) ([c6b03c1](https://github.com/zm2231/agent-hands/commit/c6b03c1926300f616b28e3180dc66f8a6feb73ef))
* find what is cut off, covered or too wide on a page ([#84](https://github.com/zm2231/agent-hands/issues/84)) ([1655b4f](https://github.com/zm2231/agent-hands/commit/1655b4fca37bc65a13ca1dd2252fd3df961295fc))
* give the user's Chrome every action private browsers have ([#75](https://github.com/zm2231/agent-hands/issues/75)) ([50f927e](https://github.com/zm2231/agent-hands/commit/50f927e52f2751d04b94967fbd2737b7bba40566))
* keep the tabs agents open in your Chrome in one folded tab group ([#89](https://github.com/zm2231/agent-hands/issues/89)) ([4378fff](https://github.com/zm2231/agent-hands/commit/4378fff49ad79712dc04252ff7cdd1e8e02d4ddc))
* pause until the user has done something, such as a login ([#82](https://github.com/zm2231/agent-hands/issues/82)) ([7d2c424](https://github.com/zm2231/agent-hands/commit/7d2c42418b3b6056034a4c5822ab8c541d263519))
* read network responses, and get the files a page downloads ([#80](https://github.com/zm2231/agent-hands/issues/80)) ([b8279de](https://github.com/zm2231/agent-hands/commit/b8279def8dc7b6ca037903813f440b3ffbdb19bc))
* run Playwright scripts and tests in an open tab ([#78](https://github.com/zm2231/agent-hands/issues/78)) ([f563827](https://github.com/zm2231/agent-hands/commit/f56382724fd4e6664d1d36adc27dc4474eca605d))
* saved browser workflows ([#77](https://github.com/zm2231/agent-hands/issues/77)) ([8a875cf](https://github.com/zm2231/agent-hands/commit/8a875cf75fbf52a89c5d8edb215b190dba613c3a))
* say what blocks a page, a tab or an element, and return the page after navigate ([#76](https://github.com/zm2231/agent-hands/issues/76)) ([57322e2](https://github.com/zm2231/agent-hands/commit/57322e2a16fb7c9aa2729fa49856e29381013c16))
* see a page as a phone does, on a slow network or processor ([#85](https://github.com/zm2231/agent-hands/issues/85)) ([9b7a960](https://github.com/zm2231/agent-hands/commit/9b7a960e0412012f2e30452f494f523e26eac956))


### Bug Fixes

* keep the user's app in front when a page opens a tab ([#81](https://github.com/zm2231/agent-hands/issues/81)) ([e964965](https://github.com/zm2231/agent-hands/commit/e9649651b5b98c1cc1802dd8b0577cd4382e84e7))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @zmerchant/browser-tabs bumped from 0.1.2 to 0.2.0

## [0.10.0](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.9.1...agent-hands-v0.10.0) (2026-12-24)


### Features

* bridge the user's Chrome to the shared browser engine ([#68](https://github.com/zm2231/agent-hands/issues/68)) ([9a14156](https://github.com/zm2231/agent-hands/commit/9a14156b8f7b46de0385c7ceee754025b57f42c9))


### Bug Fixes

* close a session whose page never answers, and say what went wrong ([#72](https://github.com/zm2231/agent-hands/issues/72)) ([d67f5c3](https://github.com/zm2231/agent-hands/commit/d67f5c3e1331556b4b3b75ee07086c22b31ac7d6))
* handle stuck pages in the user's own Chrome ([#74](https://github.com/zm2231/agent-hands/issues/74)) ([756efd2](https://github.com/zm2231/agent-hands/commit/756efd201dc7b453c924c0938fb073c5baf54a01))
* keep the native host up when one agent leaves, stalls or sends too much ([#70](https://github.com/zm2231/agent-hands/issues/70)) ([626296f](https://github.com/zm2231/agent-hands/commit/626296f42b322996e5403fc18d4d70a4c84c0159))
* leave a page that a script holds, and word errors plainly ([#73](https://github.com/zm2231/agent-hands/issues/73)) ([bfd3fdd](https://github.com/zm2231/agent-hands/commit/bfd3fdd5df954ea4faf13fcf4bc968520397b435))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @zmerchant/browser-tabs bumped from 0.1.1 to 0.1.2

## [0.9.1](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.9.0...agent-hands-v0.9.1) (2026-12-23)


### Bug Fixes

* **browser-tabs:** run functions given to wait, and end every call in time ([#66](https://github.com/zm2231/agent-hands/issues/66)) ([4882b72](https://github.com/zm2231/agent-hands/commit/4882b726313888ca8828c676beb6fdb7008282c9))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @zmerchant/browser-tabs bumped from 0.1.0 to 0.1.1

## [0.9.0](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.8.0...agent-hands-v0.9.0) (2026-12-23)


### Features

* **browser-tabs:** add a shared package for headless browser tabs ([#57](https://github.com/zm2231/agent-hands/issues/57)) ([269d591](https://github.com/zm2231/agent-hands/commit/269d591afb483fcd074dd04dab851409f54957ae))
* **browser:** add named headless browsers ([#60](https://github.com/zm2231/agent-hands/issues/60)) ([f03aa9c](https://github.com/zm2231/agent-hands/commit/f03aa9c947827c4430599e78582e685b7fc370b4))
* **browser:** add the z-agent-browser shell command ([#64](https://github.com/zm2231/agent-hands/issues/64)) ([4c32253](https://github.com/zm2231/agent-hands/commit/4c322534a580fbe40f0c2c922a0d3ff94cb4dc7a))
* **browser:** run several steps in one call and return only what changed ([#63](https://github.com/zm2231/agent-hands/issues/63)) ([381d103](https://github.com/zm2231/agent-hands/commit/381d103d461e37da0a9698bbb69eed8f304923dc))
* show Playwright equivalents at the top of the z-agent-browser help ([#65](https://github.com/zm2231/agent-hands/issues/65)) ([b62b5b8](https://github.com/zm2231/agent-hands/commit/b62b5b8e7472e822db75e391c21f51a66e38b44e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @zmerchant/browser-tabs bumped from 0.0.0 to 0.1.0

## [0.8.0](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.7.5...agent-hands-v0.8.0) (2026-12-23)


### Features

* **host:** record a stable Node path with install-browser-host --node-path ([#54](https://github.com/zm2231/agent-hands/issues/54)) ([cf418ef](https://github.com/zm2231/agent-hands/commit/cf418ef66faeca2dabc34386b04f0d5e95cd30ca))


### Bug Fixes

* **browser:** return pages as plain text, wait for the right tab, and let stop end a pending connection ([#56](https://github.com/zm2231/agent-hands/issues/56)) ([ac74fa5](https://github.com/zm2231/agent-hands/commit/ac74fa59ba9e8e646514cd52dd2faa1f3e068bfa))

## [0.7.5](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.7.4...agent-hands-v0.7.5) (2026-12-22)


### Bug Fixes

* **extension:** reconnect when Chrome or its profile starts again ([#51](https://github.com/zm2231/agent-hands/issues/51)) ([12420ff](https://github.com/zm2231/agent-hands/commit/12420ff579111cad79c67af3a8998f55cc4dc151))

## [0.7.4](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.7.3...agent-hands-v0.7.4) (2026-11-09)


### Bug Fixes

* **desktop:** let Computer Use find codex when ChatGPT is closed ([#49](https://github.com/zm2231/agent-hands/issues/49)) ([f2a00d7](https://github.com/zm2231/agent-hands/commit/f2a00d758276290e19e710c6695c81bba90d2e8e))

## [0.7.3](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.7.2...agent-hands-v0.7.3) (2026-11-09)


### Bug Fixes

* **desktop:** stop leaving frozen codex processes behind on shutdown ([#47](https://github.com/zm2231/agent-hands/issues/47)) ([dd6d8b7](https://github.com/zm2231/agent-hands/commit/dd6d8b71544ba6732056a8efd5c5c38dcf08c199))

## [0.7.2](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.7.1...agent-hands-v0.7.2) (2026-10-14)


### Bug Fixes

* **extension:** keep reconnecting to the native host instead of giving up ([#44](https://github.com/zm2231/agent-hands/issues/44)) ([ab1acb0](https://github.com/zm2231/agent-hands/commit/ab1acb0ca86ef8ce2bba2715fe9855e5d85f5dcb))

## [0.7.1](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.7.0...agent-hands-v0.7.1) (2026-10-11)


### Bug Fixes

* **desktop:** target apps by path so copies sharing a bundle id stay distinct ([#41](https://github.com/zm2231/agent-hands/issues/41)) ([5f631f5](https://github.com/zm2231/agent-hands/commit/5f631f5a64f7765471d73060b8c0d62863e807a5))

## [0.7.0](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.6.3...agent-hands-v0.7.0) (2026-10-11)


### Features

* **browser:** add press_key and close actions ([#39](https://github.com/zm2231/agent-hands/issues/39)) ([0880cec](https://github.com/zm2231/agent-hands/commit/0880cecccd0a1c8ad1e605bf99a2402f1643505e))

## [0.6.3](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.6.2...agent-hands-v0.6.3) (2026-10-11)


### Bug Fixes

* **desktop:** launch the Computer Use client directly from codex ([#37](https://github.com/zm2231/agent-hands/issues/37)) ([e6fee0d](https://github.com/zm2231/agent-hands/commit/e6fee0de37f586bb93cf17f737532de577bd2fe5))

## [0.6.2](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.6.1...agent-hands-v0.6.2) (2026-10-04)


### Bug Fixes

* **desktop:** find the Codex binary in the ChatGPT app's codex-cli bundle ([#34](https://github.com/zm2231/agent-hands/issues/34)) ([012044a](https://github.com/zm2231/agent-hands/commit/012044aa998ecc5d10c19e75f0191ca6d71541d2))

## [0.6.1](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.6.0...agent-hands-v0.6.1) (2026-09-26)


### Bug Fixes

* **desktop:** return the tree after a mutation in compact form ([#31](https://github.com/zm2231/agent-hands/issues/31)) ([992c24d](https://github.com/zm2231/agent-hands/commit/992c24d6282e732e7427d46c046ab5dcf67954b9))

## [0.6.0](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.5.1...agent-hands-v0.6.0) (2026-09-26)


### Features

* **desktop:** act on elements by label and search the accessibility tree ([#26](https://github.com/zm2231/agent-hands/issues/26)) ([95329fa](https://github.com/zm2231/agent-hands/commit/95329fabff7e44127c24f849315fc35aa147b05f))


### Bug Fixes

* **desktop:** read fields after one-word app roles and end the tree at any trailing note ([#29](https://github.com/zm2231/agent-hands/issues/29)) ([311e53c](https://github.com/zm2231/agent-hands/commit/311e53c58ce52e4d67cd2169d0632e83d92021fe))
* **desktop:** return large accessibility trees compact and parse state sections by their format ([#28](https://github.com/zm2231/agent-hands/issues/28)) ([42bf486](https://github.com/zm2231/agent-hands/commit/42bf4869b4f51cdabe2f50475e345d39f4425cbf))
* **desktop:** show each app's usage instructions once per 10 minutes ([#30](https://github.com/zm2231/agent-hands/issues/30)) ([c0a85c5](https://github.com/zm2231/agent-hands/commit/c0a85c52c0189f61859976772a868ae898a6e495))

## [0.5.1](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.5.0...agent-hands-v0.5.1) (2026-09-26)


### Bug Fixes

* **desktop:** reduce token cost of desktop responses ([#22](https://github.com/zm2231/agent-hands/issues/22)) ([d0382f9](https://github.com/zm2231/agent-hands/commit/d0382f9cf8c87b09928d76385f043370b87c3525))

## [0.5.0](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.4.1...agent-hands-v0.5.0) (2026-09-21)


### Features

* multiplex browser extension controllers ([#19](https://github.com/zm2231/agent-hands/issues/19)) ([a66ccb9](https://github.com/zm2231/agent-hands/commit/a66ccb9837b146eb9bf2ff62784f1a016d52a7fa))


### Bug Fixes

* **desktop:** surface tool output instead of structuredContent ([#21](https://github.com/zm2231/agent-hands/issues/21)) ([cd79341](https://github.com/zm2231/agent-hands/commit/cd79341ddd89c2532f09f6c552f73958e24e29b4))
* sync browser and server versions ([#18](https://github.com/zm2231/agent-hands/issues/18)) ([790df4a](https://github.com/zm2231/agent-hands/commit/790df4aca186bccac7e2c8a8f48531dfaba0db67))

## [0.4.1](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.4.0...agent-hands-v0.4.1) (2026-09-15)


### Bug Fixes

* add browser host installer CLI ([#16](https://github.com/zm2231/agent-hands/issues/16)) ([49950d2](https://github.com/zm2231/agent-hands/commit/49950d2a6301156c50df46ab91d2c627c512ba8f))

## [0.4.0](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.3.3...agent-hands-v0.4.0) (2026-09-15)


### Features

* AGENT_HANDS_SURFACES env flag for surface selection ([e5e808c](https://github.com/zm2231/agent-hands/commit/e5e808cb1c51a99cae45f3bcdc70392982cf3744))
* auto-snapshot on mutation (observe: true) ([d9e15ad](https://github.com/zm2231/agent-hands/commit/d9e15ad309594aacffaffe8e60abc915d25a1234))
* **browser:** add real Chrome extension transport with auto-detection ([#11](https://github.com/zm2231/agent-hands/issues/11)) ([dadf48f](https://github.com/zm2231/agent-hands/commit/dadf48fe0e4ce9eaac9a8e2277427a14d3c81261))
* desktop_batch - same-app declarative batching ([ee8c2bb](https://github.com/zm2231/agent-hands/commit/ee8c2bb16931a365d5345ed4382a982889bf02a7))
* initial implementation - kernel, desktop surface, browser surface ([b499dd3](https://github.com/zm2231/agent-hands/commit/b499dd373ef88decd15992091cc26d524a0c98e8))
* retained broker session with idle timeout ([764053f](https://github.com/zm2231/agent-hands/commit/764053f22bc9dc79b8bc23d84d51b50f2a2f96b8))
* trim large AX trees, save full to tmp file ([2e85a17](https://github.com/zm2231/agent-hands/commit/2e85a1769c685b284feb066290ce7388a49c908f))


### Bug Fixes

* address all review findings ([219c0ed](https://github.com/zm2231/agent-hands/commit/219c0eddf9cc998962c7bb2f348b6c7677e6ec0e))
* auto-activate CUA context, preserve session on recoverable errors ([a15738f](https://github.com/zm2231/agent-hands/commit/a15738f17a742d5b96da68fce24aaf9f6459aa68))
* auto-launch SkyComputerUseService for cursor overlay ([8d96e91](https://github.com/zm2231/agent-hands/commit/8d96e9166b5ce82b1adb7cd2b50e786ab8c5a9a7))
* AX tree value cap matches actual tree format ([ba1ef0a](https://github.com/zm2231/agent-hands/commit/ba1ef0abf599a2ebfab93aa73b53e758041263dc))
* batch mutations return status only, always cap AX values ([593c333](https://github.com/zm2231/agent-hands/commit/593c33322b5d6ea6272abe6ad0d2d74e97228a1f))
* bridge listener leak + regression tests ([c7fac3f](https://github.com/zm2231/agent-hands/commit/c7fac3f9a4aa6fab400e8b679384366ea26e6824))
* broker parity with reference implementation ([f6284f3](https://github.com/zm2231/agent-hands/commit/f6284f3790dd82299e697bb72ab3736d98d909e2))
* **broker:** reject upstream schema drift ([f2c949e](https://github.com/zm2231/agent-hands/commit/f2c949eebcd300b7633fe74efa093c3ca75336ac))
* **broker:** strip codex/auth-change so Computer Use connects on codex 0.154 ([#5](https://github.com/zm2231/agent-hands/issues/5)) ([18bb0e5](https://github.com/zm2231/agent-hands/commit/18bb0e5946c8e1fad73c2af52620ccd599d22900))
* desktop inventory parsing: tools is an object map, not an array ([af289e5](https://github.com/zm2231/agent-hands/commit/af289e579620a6a1dacb886f3799ba2b13158347))
* **desktop:** broker contract parity (metadata, activation, schema drift) ([a44c268](https://github.com/zm2231/agent-hands/commit/a44c2684ee20aaf62a422792bafb1c12866f4350))
* **desktop:** return execution metadata ([a3e21ad](https://github.com/zm2231/agent-hands/commit/a3e21adfc1649b1ad00cf36f193da77b720808ba))
* **desktop:** scope activation to broker sessions ([e158cac](https://github.com/zm2231/agent-hands/commit/e158cac29b45ad3b8bfb072f854c5202fc9efc27))
* harden browser surface inputs and abort propagation ([499c8d9](https://github.com/zm2231/agent-hands/commit/499c8d903b27425122d05acc71fc29706b604322))
* remove structuredContent from all MCP responses ([1bca68f](https://github.com/zm2231/agent-hands/commit/1bca68f8976c2b347b4544fb0ba9af2470e702d4))
* strip screenshots from batch get_app_state results ([b204be1](https://github.com/zm2231/agent-hands/commit/b204be1c50c0f7dc99705d27050aea636f24f458))

## [0.3.3](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.3.2...agent-hands-v0.3.3) (2026-09-14)


### Bug Fixes

* **broker:** strip codex/auth-change so Computer Use connects on codex 0.154 ([#5](https://github.com/zm2231/agent-hands/issues/5)) ([4873acf](https://github.com/zm2231/agent-hands/commit/4873acf75d2e121aeb227586bf5646e6776e8554))

## [0.3.2](https://github.com/zm2231/agent-hands/compare/agent-hands-v0.3.1...agent-hands-v0.3.2) (2026-09-14)


### Bug Fixes

* **broker:** reject upstream schema drift ([f2c949e](https://github.com/zm2231/agent-hands/commit/f2c949eebcd300b7633fe74efa093c3ca75336ac))
* **desktop:** broker contract parity (metadata, activation, schema drift) ([0088fc5](https://github.com/zm2231/agent-hands/commit/0088fc5de83c1e716905443ee0d9683990049a96))
* **desktop:** return execution metadata ([a3e21ad](https://github.com/zm2231/agent-hands/commit/a3e21adfc1649b1ad00cf36f193da77b720808ba))
* **desktop:** scope activation to broker sessions ([e158cac](https://github.com/zm2231/agent-hands/commit/e158cac29b45ad3b8bfb072f854c5202fc9efc27))
