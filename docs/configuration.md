# Advanced Configuration

While most users can use the default settings, you can tune the proxy behavior via the **Settings → Server** tab in the WebUI or by creating a `config.json` file.

## Environment Variables

The proxy supports the following environment variables:

| Variable | Description | Default |
|----------|-------------|---------|
| `PORT` | Server port | `8080` |
| `HOST` | 监听地址；远程部署需显式设置 | `127.0.0.1` |
| `HTTP_PROXY` | Route outbound requests through a proxy | - |
| `HTTPS_PROXY` | Same as HTTP_PROXY (for HTTPS requests) | - |
| `API_KEY` | 保护 `/v1/*` 模型 API；不输出到日志 | 未配置时自动生成 |
| `WEBUI_PASSWORD` | 启用受保护管理功能所需密码 | 未设置时禁用管理功能 |
| `DEBUG` | Enable debug logging (`true`/`false`) | `false` |
| `DEV_MODE` | Enable developer mode (`true`/`false`) | `false` |
| `FALLBACK` | Enable model fallback (`true`/`false`) | `false` |
| `FALLBACK_ANTIGRAVITY_VERSION` | Override the User-Agent version string (useful when Google APIs reject old versions) | `1.23.2` |
| `ANTIGRAVITY_CLIENT_VERSION` | Override the X-Client-Version header sent to the API (prevents "no longer supported" errors) | Auto-detected from product.json |
| `ANTIGRAVITY_CLIENT_VERSION_FALLBACK` | Override the fallback X-Client-Version (used when product.json is not found) | `1.110.0` |
| `CLAUDE_CONFIG_PATH` | Path to `.claude` directory for CLI settings (for systemd/service deployments) | `~/.claude` |

### 安全默认行为

服务默认仅监听回环地址。远程部署需要显式设置 `HOST`，并通过受控反向代理或 VPN 限制管理入口；OAuth 回调始终只监听回环地址，不受 `HOST` 影响。

管理密码必须通过 `WEBUI_PASSWORD` 或配置文件中的 `webuiPassword` 设置，不能匿名进入 WebUI 初始化密码。模型 API 的 Key 与管理密码相互独立；自动生成的主 Key 从受保护的 `~/.config/antigravity-proxy/config.json` 读取。

匿名 `/health` 仅返回 `{"status":"ok"}`，不查询上游账号；已登录管理员保留详细诊断。WebUI OAuth 流程绑定发起会话，远程环境可使用同一会话手工提交回调。

管理界面只能读写八个现有代理环境变量；磁盘上的私人 hooks、permissions 和其他环境变量会保留，但不通过该接口返回。包含非白名单字段的旧 CLI 预设会明确报错，不自动删除。

诊断转储 `ANTIGRAVITY_DUMP_REQUEST_BODY=1` 默认关闭，开启后仅记录通过 API Key 鉴权的请求，内容仍未经脱敏。POSIX 下目标目录和文件分别收紧至 `0700`、`0600`；旧账号及 API Key 文件在首次成功保存时收紧。Windows ACL 需要另行核查。

上述启动配置变更需要重启服务；代码修复不会撤销已泄露的 Google 授权或轮换现有密钥。

### Setting Environment Variables

#### Inline (single command)

Set variables for just one command. Works on macOS, Linux, and Windows with Git Bash/WSL:

```bash
PORT=3000 HTTP_PROXY=http://proxy:8080 npm start
```

#### macOS / Linux (persistent)

Add to your shell profile (`~/.zshrc` or `~/.bashrc`):

```bash
export PORT=3000
export HTTP_PROXY=http://proxy:8080
```

Then reload: `source ~/.zshrc`

#### Windows Command Prompt (persistent)

```cmd
setx PORT 3000
setx HTTP_PROXY http://proxy:8080
```

Restart your terminal for changes to take effect.

#### Windows PowerShell (persistent)

```powershell
[Environment]::SetEnvironmentVariable("PORT", "3000", "User")
[Environment]::SetEnvironmentVariable("HTTP_PROXY", "http://proxy:8080", "User")
```

Restart your terminal for changes to take effect.

### HTTP Proxy Support

If you're behind a corporate firewall or VPN, you can route all outbound API requests through a proxy server:

```bash
# Route through a local proxy (e.g., for debugging with mitmproxy)
HTTP_PROXY=http://127.0.0.1:8888 npm start

# Route through a corporate proxy
HTTP_PROXY=http://proxy.company.com:3128 npm start

# With authentication
HTTP_PROXY=http://user:password@proxy.company.com:3128 npm start
```

The proxy supports `http_proxy`, `HTTP_PROXY`, `https_proxy`, and `HTTPS_PROXY` (case-insensitive).

## Configurable Options

- **模型 API 鉴权**：通过 `API_KEY` 环境变量或配置中的 `apiKey` 设置；未配置时自动生成。
- **管理密码**：通过 `WEBUI_PASSWORD` 或配置中的 `webuiPassword` 设置；未设置时禁用受保护管理功能。
- **Custom Port**: Change the default `8080` port.
- **Retry Logic**: Configure `maxRetries`, `retryBaseMs`, and `retryMaxMs`.
- **Rate Limit Handling**: Comprehensive rate limit detection from headers and error messages with intelligent retry-after parsing.
- **Load Balancing**: Adjust `defaultCooldownMs` and `maxWaitBeforeErrorMs`.
- **Persistence**: Enable `persistTokenCache` to save OAuth sessions across restarts.
- **Max Accounts**: Set `maxAccounts` (1-100) to limit the number of Google accounts. Default: 10.
- **Quota Threshold**: Set `globalQuotaThreshold` (0-0.99) to switch accounts before quota drops below a minimum level. Supports per-account and per-model overrides.
- **Endpoint Fallback**: Automatic 403/404 endpoint fallback for API compatibility.
- **Auto Model Routing**: Define a prioritized model chain served by the `auto` alias (`autoModel` in config, or WebUI → Models).

Refer to `config.example.json` for a complete list of fields and documentation.

## Auto Model Routing

`auto` is a virtual model alias — not a Cloud Code model. Requests for `auto` walk an
ordered priority chain and switch to the next entry **only when the current model's
quota is exhausted** (upstream `QUOTA_EXHAUSTED`). Ordinary rate limits, capacity
backoff and other errors abort the chain instead of silently consuming a fallback.

```json
{
  "autoModel": {
    "enabled": true,
    "models": [
      { "model": "claude-opus-4-6-thinking", "priority": 1 },
      { "model": "gemini-pro-agent", "priority": 2 }
    ]
  }
}
```

- `priority`: positive integer; **lower runs first**, ties keep configuration order.
- Max 10 entries. Duplicates (after alias/`modelMapping` resolution) are rejected on write.
- `model` may be an alias from `MODEL_MAP` or a `modelMapping` key; an entry resolving back to `auto` is rejected.
- With `enabled: false` or an empty chain, `/v1/messages` and `/v1/chat/completions` return `400 invalid_request_error` pointing at WebUI → Models.
- `auto` is **not** included in server presets (the chain is machine-local) and is not a valid `modelMapping` target for preset import.
- Streaming: a switch is only possible before the first SSE event; after that, failures surface as SSE error events.
