# SMCU4 numbered protocol

Notes for the numbered SMCU4 dialect used by the ProtoMat S63, S64, S103 and S104.
Profile travel, spindle and tool-slot values are from published machine specifications.
Wire behavior is provisional — verify on hardware. No physical machine has been connected.

## Numbered exchanges

- Framing and CRC use the existing SMCU4 codec. Transmit slots advance modulo 10.
- A command payload begins with a separate two-character uppercase hex identifier.
- Connection setup uses empty control frames 0x04 and 0x10.
- Command text has no spaces between opcode and arguments. Axes are numbered 0, 1 and 2.
- Circular arcs use native AA commands.
- A transport ACK is separate from the numbered result. The host then acknowledges that result.
  A transport ACK alone is not completion. The smcu4.ts helper keeps those steps distinct.

## Still needs hardware

1. Confirm handshake, completion, error replies, idle watchdog, tool change, stop behavior and coordinates on a physical controller.
2. Keep unknown signals unknown.
3. Keep the hardware opt-in. Dialects remain provisional until verified on hardware.

### Offline numbered-exchange check

The checker (smcu4-exchange-check.ts) verifies numbered requests, a matching transport ACK,
a matching numbered result, and the host acknowledgement of that result. It rejects truncation,
wrong command ID or slot, premature completion, and reply-slot reuse. It cannot send commands
to a machine.

Run it on a local JSONL log of direction and raw telegram records:

    bun run scripts/check-smcu4-exchanges.ts /path/to/local-log.jsonl

The command prints counts only. It exits nonzero for malformed or incomplete numbered exchanges.
It sends nothing over USB, serial or network, and it is not a machine readiness check.
