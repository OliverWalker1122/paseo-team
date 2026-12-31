# Contributing

Thanks for helping improve Paseo Team.

## Before you start

- For bugs, open an issue with your Paseo version, the provider and model involved, and steps to reproduce.
- For new features, open an issue first so we can agree on scope before you write code.
- Report security problems privately as described in [SECURITY.md](./SECURITY.md), not in a public issue.
- Please follow our [Code of Conduct](./CODE_OF_CONDUCT.md) in all interactions.

## Development setup

Use Node.js 22.18 or later and Git. Clone the repository and run `npm ci`. Offline checks use local fixtures and do not require a running Paseo host. Keep provider credentials out of these checks. CI runs on Ubuntu with Node 22.18 and 24 and on Windows and macOS with Node 24. WSL uses the Linux commands.

```bash
SKIP_DOTENV=true DOTENV_CONFIG_PATH=/dev/null npm run ci
SKIP_DOTENV=true DOTENV_CONFIG_PATH=/dev/null npm run check:listing
SKIP_DOTENV=true DOTENV_CONFIG_PATH=/dev/null npm run test:coverage
SKIP_DOTENV=true DOTENV_CONFIG_PATH=/dev/null git diff --check
```

In a dedicated PowerShell session on Windows, run the same checks with the native null device.

```powershell
$env:SKIP_DOTENV = 'true'
$env:DOTENV_CONFIG_PATH = 'NUL'
npm run ci
npm run check:listing
npm run test:coverage
git diff --check
```

## Testing tiers

- **L1** runs offline unit, SDK transport, prompt, configuration and client interaction tests via `npm run test:unit`. The client harness simulates components and hooks. Check rendering separately on target devices.
- **L2** runs `npm run test:integration` against an in-memory host for lifecycle hooks, RPCs and subscriptions. CI runs L1 and L2. The coverage gate requires at least 80% line coverage.
- **L3** is opt-in. Only on a dedicated test host with permission to change plugin state, install a local checkout using `paseo plugin add .` from the repository root. Reload it with `paseo plugin reload paseo-team` when needed. The separate `npm run test:e2e` command enables live testing. Set `PASEO_E2E_CWD` to a disposable test project first. The test creates real sessions, asks a provider to edit a temporary file and can incur charges.

## Listing preflight

Follow the [Paseo publishing guide](https://paseo.sh/docs/plugins/publishing). Keep the English description in both manifests and the Chinese text under `translations["zh-CN"]`. Include both overviews and the assets directory in the package. Keep installation commands in the READMEs.

- `npm run check:plugin` audits source boundaries, links, descriptions, overview content and declared images. An empty default media array is allowed during development.
- `npm run check:listing` also requires default media, checks packaging and runs Markdown lint. The project accepts local PNG, JPEG and WebP screenshots under `assets/` and a PNG icon. The checker inspects paths and headers offline.
- Verify the actual UI, language and privacy of each image manually. Use sample data. Put English screenshots in `media` and Simplified Chinese screenshots in `translations["zh-CN"].media`. Check for account names, project paths, credentials and embedded metadata. Passing the local checks does not establish registry approval.

## 上架前核对

使用上方隔离命令运行离线检查。常规检查允许暂缺默认截图，严格预检另查默认媒体、打包清单和文档格式。英文截图放在顶层 `media`，简体中文截图放在 `translations["zh-CN"].media`。请用示例数据逐张核对界面、语言和隐私信息，包括文件元数据。真实主机测试可能改动工作区并产生费用，需单独授权。

## Pull requests

1. Create a branch from `main`.
2. Keep each pull request focused on one change.
3. Format changes with `npm run format` and run the offline checks above.
4. Add or update tests in `tests/` for any behavior change.
5. Update both READMEs, both overviews and `CHANGELOG.md` when relevant behavior changes.

## Code guidelines

- **Cross-platform client.** Code in `client/` and `shared/` uses React Native primitives and host UI components only: no DOM elements, no `window` or `document`, no `node:` imports.
- **Shared contracts.** Every RPC and subscription is a Zod contract in `shared/contracts.ts`, validated on both sides.
- **Both languages.** Keep UI text in `shared/i18n.ts` and provide English and Chinese versions of role prompts.
- **No secrets.** Never read `.env` files, print environment variables, or hardcode private local paths in source or tests.
- **Stay in scope.** The plugin coordinates agents. Workspaces, worktrees, commits and merges belong to Paseo and the user.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](./LICENSE).
