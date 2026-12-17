# Vault: how Bots sign in and use API tokens

Step by step: how a Bot signs in with a saved login, uses an API token without seeing it, and asks for a new password, token or key through the Vault.

The Vault holds your saved logins, API tokens and contact info, shared by all your Bots. You see and edit it in **Settings › Vault**. Bots use it through the `vault_*` tools on the gateway's `bot` MCP server, always passing their main thread id. The rules every Bot follows are in its `AGENTS.md`; this guide is the full walkthrough behind them.

## The rules

- Passwords, tokens and keys go only through the Vault. A Bot never asks for one in chat, never writes one into memory, files, open tasks or messages, and never keeps one only in T3's secret store.
- A Bot never reads a website password: not from files, environment variables, the vault file or its key, the page (it never reads a password field back), or screenshots.
- A login fills only on its saved website and that site's subdomains. A fill refused for another domain means the page may be a lookalike: the Bot stops and asks you whether it's the same service, and doesn't work around it.
- If you decline to give a secret, the Bot doesn't ask again in chat or any other way; it says what is blocked and carries on without it.

## Signing in to a website

1. Call `vault_list`. It shows each login's id, website, username, hints (when to use it) and whether it's an API token, never the secret.
2. Open the site's sign-in page in the Bot's browser tab.
3. Type the username, or call `vault_fill_username` with the login id.
4. Click into the password field itself. Never fill into a search box, chat box or any field that isn't the site's password field.
5. Call `vault_fill_password` with the login id. The gateway types the password into the focused field; the Bot only gets "filled".
6. Submit, and take a fresh snapshot of the page.

Single sign-on, 2FA codes, passkeys and CAPTCHAs still need you: the Bot leaves its tab on that page and asks you to **Take over**.

## Using an API token

For a login saved with `apiToken: true`:

1. Call `vault_secret_file` with the login id. It returns the path of a file holding the token.
2. Read that file inside the command that needs it, for example:

   ```sh
   TOKEN="$(cat <file>)" && curl -H "Authorization: Bearer $TOKEN" https://api.example.com/…
   ```

3. Never print the token. The file is deleted after an hour, so call `vault_secret_file` again whenever the token is needed, and remember the login id (not the file's path).

## Asking for a new password, token or key

When nothing saved fits, the Bot saves a new login. This is the only way it asks for a secret:

1. **Username or email.** It isn't secret: the Bot asks for it in chat, or in the same card as the secret (step 2).
2. **Ask with T3's `request_secret`**, with `delivery: "file"`, a label like "Home Assistant access token" or "GitHub password", and a reason that says where to get it.
   - If the value comes from a sign-in or settings page and the tool takes a `url`, the Bot puts that page there; the card shows it as a button.
   - If the tool takes `fields`, the Bot can ask for the username or email in the same card: one field with `secret: false` for it, and one for the password, token or key. It returns `files` by field name.
   - You get a secure card in the app and in T3 Code.
3. **Save it right away** with `vault_save_login`: the website, the secret's file, the username, a short title and hints, and `apiToken: true` for API tokens and keys (false for website passwords). With `fields`, the Bot reads the username from its own file (it isn't secret), then deletes that file. It never reads the secret's file itself. It gets back a loginId and fills or uses the login from there.

### If you paste a secret into chat

The Bot doesn't ask again. It calls `request_secret` with `value` set to exactly what you pasted and `delivery: "file"` (no card is shown), saves the file it returns with `vault_save_login` as in step 3, and suggests you change the secret if it was sensitive. It never repeats it in a reply.

## Contact info

Names, emails, phone numbers and addresses in the Vault are there for Bots to type into forms. When a Bot needs details that aren't saved, it asks in chat, then saves them with `vault_save_contact`.
