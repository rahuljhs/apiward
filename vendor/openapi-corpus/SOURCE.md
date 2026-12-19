# Real-world OpenAPI corpus (manifest only)

`manifest.json` pins 179 public OpenAPI descriptions by URL (at a fixed commit)
and sha256. The files themselves are **not** committed: `node scripts/corpus.ts fetch`
downloads them into `specs/` (gitignored), and `node scripts/corpus.ts` checks them all.

| Source | Commit | Specs | License of the data |
|---|---|---|---|
| https://github.com/APIs-guru/openapi-directory (every 14th `openapi.yaml`, plus Microsoft Graph, AWS EC2, Stripe) | `f04b8d0bcd39c52e1cf3ad7a5fe744709832ae49` | 144 | CC0-1.0 (directory); each API's terms apply to its description |
| Same repository and commit: `swagger.yaml` files (Swagger 2.0), every 20th of the 491 that were used to build the support for it (all that aren't Azure's, and every 12th of Azure's) | `f04b8d0bcd39c52e1cf3ad7a5fe744709832ae49` | 25 | Same |
| https://github.com/github/rest-api-description (`descriptions-next`, OpenAPI 3.1, JSON and YAML) | `d06585d69e4dc88fe93c08e62de58c594a2194d4` | 2 | MIT |
| https://github.com/Redocly/museum-openapi-example | `2770b2b2e59832d245c7b0eb0badf6568d7efb53` | 1 | MIT |
| https://github.com/bump-sh-examples/train-travel-api (OpenAPI 3.2) | `d0996aff3c4951a3c3618e2744e011ae6115f2f5` | 1 | see repository |
| https://github.com/twilio/twilio-oai (JSON) | `a3e114330c3a24cf88118553ce9d4c69b7c0b67c` | 3 | Apache-2.0 |
| https://github.com/box/box-openapi (JSON) | `b84b43912b5991aaf38e0484535adf6dca1d8217` | 1 | Apache-2.0 |
| https://github.com/plaid/plaid-openapi | `e9124cdd880bfada39026287112f5faedf772058` | 1 | MIT |
| https://github.com/stripe/openapi (JSON) | `5c8a12aa590678845b5c19de47378aa099ff78bf` | 1 | MIT |

Mix: 25 × 2.0, 143 × 3.0.x, 10 × 3.1.0, 1 × 3.2.0; 173 YAML, 6 JSON; 0.002–25.8 MB (104 MB total).
