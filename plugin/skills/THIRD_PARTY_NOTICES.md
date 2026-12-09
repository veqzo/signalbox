# Third-party skills

Every skill in this folder is the work of its upstream authors, except `ship`, `release`, `worktree-setup`, `open-source` and `route-tickets`. Those five are my own work under the MIT license. Each skill folder keeps its license file (`LICENSE`).

## mattpocock/skills (MIT)

The skills listed in `upstream.json` are vendored from [mattpocock/skills](https://github.com/mattpocock/skills) at the commit pinned there. `scripts/skills/vendor-upstream.js` copies them from that commit. Each vendored folder has an `UPSTREAM` file with its upstream path and commit, and the name of its local patch file if there is one (`_patches/<name>.patch`). A folder without a patch file is identical to upstream. `node scripts/skills/vendor-upstream.js --check` proves it.

## Other skills

The copies here may be older or newer than upstream; the commit column is the upstream state the license files were taken from (2026-11-05).

| Skill | Upstream path | License | Changes in this copy |
|---|---|---|---|
| `apple-design` | [emilkowalski/skills](https://github.com/emilkowalski/skills) `skills/apple-design` | MIT | `description` in the frontmatter shortened; `Initial Response` section removed |
| `impeccable` 4.8.0 | [pbakaus/impeccable](https://github.com/pbakaus/impeccable) `.claude/skills/impeccable` | Apache-2.0 | one line in `SKILL.md` shortened; there are also unintended differences from the upstream commit; see `NOTICE.md` |

Upstream commits:

| Repository | Commit |
|---|---|
| emilkowalski/skills | `c8a79627b59d72d764d6ab6f2c87c09a48169833` |
| pbakaus/impeccable | `c8891a9ae865d6ee311836ae5199bfce0fe115b1` |
| ehmo/platform-design-skills | `dc2be825d8b439caea78e9eaa8fb3ac23b0ff3e9` |

`impeccable/reference/ios.md` and `impeccable/reference/android.md` are derived from [ehmo/platform-design-skills](https://github.com/ehmo/platform-design-skills) (MIT). Its license is kept as `impeccable/LICENSE-platform-design-skills`, and impeccable's own `NOTICE.md` is kept unchanged.

"Files differ" means the copy is not identical to the upstream commit above. The copies were taken earlier; intended local changes are listed in the table. Compare with upstream before you assume a difference is deliberate.
