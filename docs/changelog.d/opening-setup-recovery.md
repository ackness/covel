### Fixed

- **Retry opening setup from the dialogue.** The dialogue, stage, and top notice share the same retry action. Setup failures and the getting-ready screen also point to AI roles when a model with credentials still needs an assignment. The Select World button has more room around it. See [opening setup and recovery](../en/builtin/features.md).
- **Model capability prefix matching and provider role guidance.** Capability prefix matching now requires a version delimiter and respects model namespaces, preventing unrelated models from matching non-text entries. Adding the first text model to an existing provider now auto-binds core text roles, and provider settings link straight to AI roles when new models still need an assignment.
