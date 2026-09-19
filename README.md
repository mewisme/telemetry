# Telemetry

Shared multi-product telemetry ingestion service running on Cloudflare Workers and Workers Analytics Engine.

## API

### Health

```http
GET /health
```

### Events

```http
POST /v1/products/{product}/events
Content-Type: application/json
```

```json
{
  "schema": 1,
  "events": [
    {
      "name": "command.executed",
      "anonymous_id": "install-id",
      "version": "0.4.0",
      "os": "linux",
      "arch": "amd64",
      "interface": "cli",
      "command": "doctor",
      "duration_ms": 12,
      "success": true
    }
  ]
}
```

The product is derived from the URL path. Clients do not send a product field.

## Limits

- Request body: 64 KiB maximum
- Batch size: 100 events maximum
- Product IDs: lowercase letters, numbers, and hyphens
- Event names: lowercase letters, numbers, dots, underscores, and hyphens
- Telemetry strings: 128 characters maximum

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm dev
```

## Deploy

Authenticate Wrangler, then deploy:

```bash
pnpm worker:login
pnpm worker:deploy
```

The Worker writes to the `telemetry_events` Analytics Engine dataset through the `TELEMETRY` binding.

## Privacy

The ingest service stores only fields explicitly supplied in accepted event payloads. It does not persist request IP addresses or Cloudflare request metadata.

Clients should not send command arguments, stdout/stderr, file paths, workspace names, prompts, tool arguments, environment variables, usernames, project contents, or other user content.

## License

MIT