# Repository structure scanner

This agent is implemented deterministically by the backend. It walks the local
repository associated with the selected conversation, excludes dependency,
version-control, cache, and build-output directories, and persists filesystem
and code-structure entities using stable identifiers. It never invokes an LLM.
