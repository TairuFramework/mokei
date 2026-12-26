---
"mokei": patch
"@mokei/host-node": patch
---

The keychain store and the JSON file store throw `StoredValueUnreadableError` for a value that cannot be read, and keep it until it is set or deleted. The error names the keychain service or the file, not the content. The JSON file store does not write to a file that is not a JSON object. Both stores take an optional `check`, and the OAuth token stores use it for the tokens.

`mokei auth list` shows such a sign-in as unreadable, and `mokei auth logout` deletes it without revocation.
