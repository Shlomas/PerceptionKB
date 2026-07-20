# Conversation context importer

Reads normalized Markdown conversation exports below a repository-relative path.
Every `## N. User` and `## N. Assistant` section becomes a persisted chat entity;
parent links retain the order within each source conversation. The chosen local
or configured default LLM extracts profile-category knowledge entities and typed
relations. Extracted entities retain explicit links to their source messages.
