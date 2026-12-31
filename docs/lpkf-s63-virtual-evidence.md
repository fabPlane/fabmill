# S63 protocol: virtual-controller evidence (2026-12-31)

CircuitPro PM 2.3 ran with a virtual FTDI controller and an emulator modeled on
an S63. The host byte stream is real CircuitPro output; machine replies were
synthesized by the emulator. No physical machine was connected. This is an
observation of the host's protocol, not validation of machine motion or safety.

| Test job | Actual host telegrams | Byte-identical decode/re-encode | Host commands with payload |
| --- | ---: | ---: | ---: |
| SmartKnob front copper | 18,128 | 18,128 | 9,064 |
| HackRF One outer copper | 96,242 | 96,242 | 48,121 |
| Corne front copper (stopped at travel limit) | 2,695 | 2,695 | 1,346 |

HackRF's capture ends with the virtual job parked after isolation, drilling
and outline. Corne's trace includes an abort sequence after a simulated travel
limit; the full unrotated panel does not fit the S63 X envelope. This is not a
physical soft-limit validation. The prior SmartKnob screenshot sequence also
showed a Windows shutdown; completeness is not assumed for that trace.

## What the host evidence establishes

- Framing and CRC round-trip in the existing codec. In 48,120 consecutive
  HackRF payload slot transitions, all advance modulo 10. The command payload
  itself begins with a separate two-character uppercase hex identifier.
- Handshake contains empty control frames 0x04 and 0x10, unlike the provisional
  text handshake. The emulator's replies are not independent confirmation of
  the real controller handshake or the semantics of those flags.
- Observed host command text has no spaces between opcode and arguments; axis
  values 0/1/2 appear, and the host uses a three-argument register command.
- HackRF used 9,047 native circular-arc commands, versus fabmill's current
  polyline-based output. Board toolpath equivalence is not established.
- The host acknowledged synthetic replies and progressed with a separate
  empty transport ACK plus command-ID-bearing result. Transport ACK alone is
  not sufficient evidence of completion. The isolated `s63-observed.ts` helper
  and tests model this distinction without transmitting to any controller.

## Still needed before enabling an S63 driver

1. Test a deterministic, asymmetric fixture through both CAM paths with
   explicitly equivalent tool geometry, clearance, offsets and cut settings;
   prove geometry and drill alignment, not just CRC equality.
2. Observe actual controller handshake, data/completion/error replies, idle
   watchdog, tool-change, stop behaviour and coordinate calibration. Keep
   unknown signals unknown. Do not infer exact motion semantics from emulator
   responses.
3. Integrate an explicit S63-specific dialect/transport state machine with
   fail-closed limits and acknowledgement handling. Do not silently replace the
   existing provisional profile or loosen hardware opt-in.

This PR does not send commands, alter the existing driver's motion behavior,
change a hardware safety setting or authorize use on a physical machine.
Raw captures and actual board coordinates are not included here; the test
fixtures use small synthetic read-only exchanges and two host control frames.

### Offline numbered-exchange replay

The replay checker (`s63-virtual-replay.ts`) checks a second layer beyond CRC:
numbered requests, a matching transport ACK, a matching numbered result, and
the host's separate acknowledgement of that result. It rejects truncation,
wrong command ID/slot, premature completion, and reply-slot reuse. It has no
transport dependency or ability to send any command to a machine.

| Captured job | Completed numbered exchanges | Host result acknowledgements | Max delayed host ACKs |
| --- | ---: | ---: | ---: |
| SmartKnob | 9,064 | 9,064 | 5 |
| HackRF One | 48,121 | 48,121 | 5 |
| Corne (aborted) | 1,346 | 1,346 | 5 |

All 58,531 numbered exchanges and 58,531 host acknowledgements across these
three private captures replay successfully. Corne also has six unclassified
control frames; their semantics are not verified. Completing every numbered
exchange does not imply the machining job succeeded (Corne was aborted).

Both earlier initialization sessions are deliberately rejected at a flash-write
payload containing whitespace. The compact single-token matcher does not yet
support opaque flash data; no flash-write behavior should be implemented or
inferred from the emulator. Full handshake, watchdog and reset semantics remain
unverified. The public unit tests use only synthetic query/control exchanges.

To repeat the check with your own authorized virtual capture (JSONL records
containing `dir` and `raw`), run:

```sh
bun run scripts/replay-s63.ts /path/to/local-capture.jsonl
```

The command outputs counts, not raw commands or reply data. It exits nonzero
for malformed or incomplete numbered exchanges. It sends nothing over USB,
serial or network and should not be used as a machine readiness check.
