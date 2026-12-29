# KAxonProgrammer

Read and change Axon servo settings from a Mac, in the browser. Unofficial: not made or endorsed by Axon Robotics.

Works in Chromium browsers with WebHID (Google Chrome, Edge; Dia not confirmed yet). Safari and Firefox can't reach USB devices.

## What works

| | V1 programmer (MAX+, MINI+, MICRO+) | V2 programmer (MAX MK2, MINI MK2) |
|---|---|---|
| Read, back up, save to file | Yes | Yes |
| Change settings, factory reset | Yes | Locked |
| Switch servo/CR mode (flash) | Locked | Locked |
| Demo without hardware | Everything | Everything |

"Locked" features are built and tested against simulated servos, but stay off for real ones until the checks in [docs/HARDWARE-TESTS.md](docs/HARDWARE-TESTS.md) pass. Nothing in this app has been run on a real servo yet. Until that changes, keep Axon's Windows software as a fallback.

The V1 box only works with V1 servos, and the V2 box only with V2 servos. That is Axon's hardware, not this app.

## Use it

1. Plug the programmer into the computer with a data USB cable, and a servo into the programmer.
2. Open the page, press **Connect programmer** and choose the Axon device.
3. Change settings, press **Write**, check the list and confirm.

Every servo is backed up when it is read and before it is written. Backups stay in this browser; use **Save file** to keep a copy. `.svo` (V1) and `.svp` (V2) files are the same format Axon's software uses.

### Presets

To give several servos the same settings, set one up, press **Save as preset** and choose which settings it includes. Then plug in each servo, press **Apply** and **Write**. **Export all** and **Import** share presets with teammates as a file. V1 and V2 presets are separate, because their settings use different scales.

## Run it on your computer

Needs Node 24.

```
npm install
npm run dev      # then open the address it prints
npm test
npm run build
```

To test against Axon's firmware files too, see [firmware/README.md](firmware/README.md).

## Publishing

The site is hosted on Vercel, set up by `vercel.json`. Once the repository is connected to a Vercel project, every push to `main` is tested and published. A failed test stops the update.

## Credits

Written from the protocol notes of [OpenAxon](https://github.com/MostlyOperational18119/OpenAxon), [Universal Servo Programmer](https://github.com/Caspar-NZ/universal-servo-programmer-mac) and [axon-servo-programmer](https://github.com/normalday843812/axon-servo-programmer). Details: [docs/PROTOCOL.md](docs/PROTOCOL.md).

No license is granted for reuse of this code. "Axon" belongs to its owner and is used only to say what hardware this works with. Use at your own risk.
