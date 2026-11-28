# Fixtures

Response bodies captured from a live UNAS Pro 4 (UNASPRO4) running UniFi OS 6.0.18 and
Drive 4.4.31, on 2026-11-28. People's names, emails, disk serials, the MAC address and
the LAN prefix are replaced; everything else is as the console sent it, including the
state that made them worth capturing: a full pool, 34 days of skipped snapshots, and a
RAID 1 pool configured to grow into RAID 6.

`log-definitions.json` keeps four of the 260 event templates; `logs.json`,
`snapshots-shared.json` are trimmed to their first entries.
