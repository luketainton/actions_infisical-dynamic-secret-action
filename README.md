# Infisical Dynamic Secret Action

Creates a short-lived lease for an Infisical dynamic secret and exports the returned credential fields to later workflow steps.

## Usage

### OIDC (recommended)

Grant `id-token: write` to the calling job and use an Infisical machine identity configured for OIDC. Configure the identity to trust only your intended issuer, audience, repository/branch subject and workflow; grant only the permission needed to create the specific dynamic secret lease. Store the machine identity UUID in a repository Actions variable, not a client secret.

```yaml
jobs:
  lease:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - name: Lease GitHub App token
        uses: https://git.tainton.uk/actions/infisical-dynamic-secret-action@<reviewed-commit>
        with:
          method: oidc
          identity-id: ${{ vars.INFISICAL_IDENTITY_ID }}
          oidc-audience: https://git.tainton.uk/owner/repository
          project-slug: homelab
          env-slug: repos-infra-renovate-config
          dynamic-secret-name: github-app
          domain: https://secrets.tainton.uk
```

The audience must match the identity's allowed audience. The action obtains a short-lived token from the Actions runtime and exchanges it for an Infisical access token. It does not fall back to Universal Auth if OIDC fails.

### Universal Auth (backwards compatible)

```yaml
- name: Lease GitHub App token
  uses: https://git.tainton.uk/actions/infisical-dynamic-secret-action@v1.0.1
  env:
    INFISICAL_CLIENT_ID: ${{ secrets.INFISICAL_CLIENT_ID }}
    INFISICAL_CLIENT_SECRET: ${{ secrets.INFISICAL_CLIENT_SECRET }}
  with:
    project-slug: homelab
    env-slug: repos/infra-renovate-config
    dynamic-secret-name: github-app
    domain: https://secrets.tainton.uk

- name: Run Renovate
  env:
    GITHUB_COM_TOKEN: ${{ env.GITHUB_COM_TOKEN }}
  run: renovate
```

Pass machine identity credentials through the step `env` block as `INFISICAL_CLIENT_ID` and `INFISICAL_CLIENT_SECRET`. The `client-id` and `client-secret` inputs are also supported for compatibility.

The action defaults `secret-path` to `/`, uses the dynamic secret's configured TTL, and exports every scalar field in the lease response through `GITHUB_ENV`. For example, a returned field named `GITHUB_COM_TOKEN` becomes available to following steps as that environment variable. Set `export-env: 'false'` to suppress environment export; metadata outputs `lease-id` and `expires-at` remain available.

The action masks the Infisical access token and each returned credential. It does not print credential values. Leases expire according to the dynamic secret's configured TTL; this action does not revoke them early.

## Inputs

| Input | Required | Description |
| --- | --- | --- |
| `method` | No | `universal` (default) or `oidc`. |
| `identity-id` | OIDC only | Infisical machine identity UUID. |
| `oidc-audience` | OIDC only | Audience to request from the Actions OIDC provider. |
| `client-id` | No | Infisical Universal Auth client ID. Prefer the `INFISICAL_CLIENT_ID` step environment variable. |
| `client-secret` | No | Infisical Universal Auth client secret. Prefer the `INFISICAL_CLIENT_SECRET` step environment variable. |
| `project-slug` | Yes | Project containing the dynamic secret. |
| `env-slug` | Yes | Environment containing the dynamic secret. |
| `dynamic-secret-name` | Yes | Dynamic secret to lease, such as `github-app`. |
| `secret-path` | No | Folder path; defaults to `/`. |
| `domain` | No | Infisical instance URL; defaults to `https://app.infisical.com`. |
| `ttl` | No | Optional lease TTL, such as `15m`; otherwise Infisical's configured default applies. |
| `export-env` | No | Export credentials to later steps through `GITHUB_ENV`; defaults to `true`. |

## Outputs

| Output | Description |
| --- | --- |
| `lease-id` | ID returned for the lease. |
| `expires-at` | Lease expiration timestamp. |

## Tests

Run `node --test test/action.test.js` for offline authentication and lease contract tests.
