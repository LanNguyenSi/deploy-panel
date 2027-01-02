/** How an outdated relay on a device is updated: the panel never changes a device. */
export function DeviceRelayUpdateNote() {
  return (
    <>
      The panel cannot update this relay. On the device, run <code>git pull</code>, <code>npm ci</code> and{" "}
      <code>npm run build</code> in its agent-relay checkout and restart the relay; for a container, pull the new
      image, remove the container and run it again.
    </>
  );
}
