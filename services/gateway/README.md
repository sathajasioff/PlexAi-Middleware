# gateway

Public entry point. Receives webhooks from GHL, PlexAi and payment providers, verifies signatures, logs the event and puts it on the queue. Never calls GHL or PlexAi directly.
