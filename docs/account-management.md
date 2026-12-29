# Account and model management

[中文](./account-management.zh.md) · [Documentation](./README.md)

Configure accounts and provider preferences in **Settings → Subscriptions → provider → Manage**. Edits stay in a local draft until saved; canceling discards them without writing to disk.

## Configuration options

- **Subscription display name / Model display name**: Customize the provider display name (used in the status-bar quota badge and subscription headings) and individual model names; leave blank to restore defaults. Display names are presentation-only and never act as routing or binding keys.
- **Alias**: Optional label such as "Personal" or "Work". Independent model entries display the alias while binding internally to the account's stable key; renaming an alias never breaks the binding.
- **Include in the LLM account pool**: Allows the account to participate in automatic pool scheduling for standard chat model entries. Enabled by default.
- **Usage limits (pause this account in the pool at)**: Optional percentage of quota used, set separately for the 5-hour, weekly and monthly windows of one account. Once any limited window that applies to the model reaches its percentage, the pool sends new requests to other accounts until that window resets; Codex purchased credits do not override a limit. See [usage limits](./pool-and-rate-limits.md#usage-limits).
- **Pool model allowlist**: Restricts which models this account may serve in the pool. "Allow all models, including future models" (absent allowlist) follows all discovered models including future additions; an explicit selection restricts to the chosen list; an empty selection permits none.
- **Independent model entry**: Adds separate single-account entries to the model picker. Disabled by default; when enabled, those entries stay bound directly to that account without pool failover.
- **Prompt cache lifetime (Claude only)**: Overrides the conversation prompt cache TTL to `5 minutes`, `1 hour`, or `Follow config`. Cache reads cost the same under either TTL, while 1-hour cache writes cost 2× base input (versus 1.25× for 5 minutes). Changes apply from the next turn after saving.
- **Google AI Ultra** uses the built-in Desktop OAuth client to sign in under **Settings → Subscriptions → Google AI Ultra**. To use a custom client, supply its ID and secret together in Settings, plugin config, or environment variables. Clearing the Settings override falls back to plugin config, then environment variables, then the built-in client. **Log out** clears the local session and leaves the Google grant active. **Disconnect** requests revocation at Google before clearing the local session. [OAuth configuration](./configuration-and-storage.md#googleaiultra-options)


## Work and personal account example

| Account | Alias | Include in automatic pool | Independent model entry |
|---|---|---|---|
| Personal account | Personal | On | Optional |
| Work account | Work | Off | On |

Standard model entries only use accounts enabled for automatic pooling. Selecting an independent model entry labeled "Work" routes exclusively to the work account; if the account is removed, its independent entry is turned off, credentials fail, or quota is exhausted, it will not silently fall back to the personal account.

## Scope and limitations

These controls govern the plugin's **LLM chat model routing** only and are not a session-wide privacy-isolation switch. Tools such as image generation, video generation, and X search retain their own account policies, and subagents explicitly selecting other models are not automatically bound to the same account. Do not rely solely on this setting when strict work/personal data isolation is required.

Provider-level **Edit model list** continues to manage model visibility, context windows, and tool toggles; account settings do not reset those preferences. The default-account star and the automatic-pool toggle are independent settings.
