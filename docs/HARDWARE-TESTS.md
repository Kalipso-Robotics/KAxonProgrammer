# Hardware tests

Do these in order. Stop if a step looks wrong, press **Save log** in the app, and keep the file. Tick **Record USB packets** in the activity log first.

## A. V1 reading (changes nothing)

1. Read a MAX+ in the app. Read the same servo in Axon's Windows software. Every value must match.
2. Repeat with a MINI+ and a MICRO+. The app shows the MICRO+ under its stored name; note what it says.
3. Unplug and replug the servo, then the programmer. The app must notice each time.

## B. V1 settings

1. **Save file** first.
2. Change Range by a few steps, write, unplug the servo, read again. The change must still be there.
3. Read it in the Windows software. The values must match.
4. Load the saved file and write it back.

## C. Record Axon's flash (Windows)

1. Install [Wireshark](https://www.wireshark.org) and tick **USBPcap** in its installer. Restart.
2. Plug in the programmer and a MAX+. Open Axon's software and press Read.
3. In Wireshark, start recording on the USBPcap interface that shows activity when you press Read.
4. In Axon's software, press Mode and flash the MAX+ Servo Mode file. Use the same mode the servo is already in.
5. Stop recording when it finishes and save as `.pcapng`.
6. On the Mac: `npm run compare -- recording.pcapng firmware/Axon_Max_Servo_Mode.sfw`

It must say MATCH. Only then set `v1Flash` to `true` in `src/core/gates.ts`.

## D. V1 flashing

1. **Test bootloader** on a MAX+. The servo must still read normally afterwards.
2. Flash the mode the servo already has. Read it, and check it moves.
3. Flash CR mode, check it, then flash Servo mode and check again.
4. Repeat with a MINI+.

Keep the Windows software ready. If a flash fails, leave everything plugged in and press **Recover servo**. If that fails, try the same file in Axon's software.

## E. V2

Needs a V2 programmer. Repeat A for reading. If every value matches Axon Software MK2 v2.0.0, in both modes, unlock `v2Write` and repeat B. Record and compare a flash as in C before unlocking `v2Flash`.
