# Protocol notes

Where the code gets its facts. The sources worked them out from Axon's Windows software; "confirmed" is what their authors report.

| Part | Source | Confirmed on hardware |
|---|---|---|
| V1 identify, read, write | OpenAxon, Universal Servo Programmer | Yes, on MINI and MAX |
| V1 flashing | OpenAxon | **No** |
| V2 identify, read, write, live test | axon-servo-programmer (software v1.1.2) | Yes, on MAX MK2 |
| V2 flashing | axon-servo-programmer | Servo mode on MAX MK2 only |

## USB

HID, product `13AA`, vendor `0471` (V1) or `0473` (V2). Each exchange is one 64-byte output report with ID 4 and one 64-byte input report.

    request   04 cmd addrHi addrLo len data...
    V1 reply  04 ok(not 0) error(0) ? ? data...
    V2 reply  04 ok(1) ? ? echo data...

| Command | Meaning |
|---|---|
| `91`, `90` | Programmer mode, read and set |
| `8A` | Identify servo |
| `CD`, `CB` | Read and write settings (at most 59 bytes a packet) |
| `5A` | Factory default, `AA` = done |
| `80` to `83` | Bootloader: enter, key exchange, data, exit |
| `AF`, `B0`, `AA`, `AB`, `AC` | V2 only: status, servo power, signal source, set pulse, start or stop pulse |

Setting offsets are in `src/core/v1.ts` (95-byte block) and `src/core/v2.ts` (59-byte block, first 44 writable).

## Flashing

1. V2 only: switch the signal output off first, and send no status or identify requests until the end. Either can freeze the programmer.
2. `80` with `01 02 03 04`. The reply has the bootloader version and two id bytes that must match the file.
3. `81` with 22 random bytes. Key = sent XOR received.
4. One `82` packet per line of the file, 22 bytes XORed with the key. Erase: `0A hi lo`, answer `55`. Write: `3A` and the record, answer = the record's checksum. V1 leaves the checksum out of the packet; V2 includes it.
5. `83` to leave.

After an error, V1 sends `83` as Axon's tool does. V2 stays in the bootloader so it can be tried again.

## Checked by us

Axon Software MK2 v2.0.0 against v1.1.2 (the version the V2 notes come from), by comparing the numeric constants in the compiled code: same USB ids and commands, and no meaningful difference in the methods that build packets, except that one of two write methods is gone. The layout of the settings block was not compared.

All 8 Axon MAX/MINI files (V1 and V2, servo and CR), offline:

- every record checksum is right
- 13 pages are erased, `0400` to `1DFF`, all before the first write. Nothing below `0400` is touched, which is where the bootloader appears to be
- the page holding the model name is among them, so a servo with an interrupted flash can't report its model
- MAX+ and MINI+ files have the same bootloader id (`0801`), as do MAX MK2 and MINI MK2 (`0822`). The id alone can't tell models apart
