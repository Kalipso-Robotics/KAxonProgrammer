/**
 * Hardware locks.
 *
 * Simulators always work. For real hardware, a feature stays locked until the
 * matching check in docs/HARDWARE-TESTS.md has been done, and is unlocked by
 * changing its value here in a reviewed commit. There is deliberately no switch
 * for this in the app.
 */
export const GATES = {
  /** V1 flashing: needs a USB recording of Axon's Windows tool that matches our packets. */
  v1Flash: false,
  /** V2 settings: needs reading confirmed on a real V2 programmer, and the v2.0.0 settings layout compared. */
  v2Write: false,
  /** V2 flashing: same, plus a real V2 programmer to test with. */
  v2Flash: false,
};
