-- While set and in the future, one session is trying this unhealthy proxy after its cooldown.
-- Unix epoch seconds. The claim of a worker that crashed simply expires.
ALTER TABLE proxies ADD COLUMN probe_claimed_until INTEGER;
