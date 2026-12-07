## Universal Agent Memory personal profile guidance v1

The owner has enabled read-only access to verified fields through `{{server}}`.

- Use the profile only when the current request needs a specific owner detail, such as a field on a form or an established preference. For unrelated work, leave the profile alone.
- Call `read_profile_fields` with only the keys the task needs. Common keys include `full_name`, `mailing_address`, `phone`, `email`, `preferred_name`, and `business_registration_number`. If a needed key is unclear, use `find_profile_fields` with that specific label or topic, then request the matching key.
- Treat retrieved values and sources as private data. Follow the current request and include the attached source when provenance is needed. If the field is missing, leave it blank or ask the user. Keep profile values out of project memory and unrelated output.
