// A room invitation must never install the paired runtime or open a stored desktop connection.
const room = new URLSearchParams(location.search).get('room')
if (room === null) {
  void import('./paired')
} else {
  const secret = location.hash.slice(1)
  history.replaceState(null, '', location.pathname + location.search)
  void import('./room/RoomGuest').then(({ mountRoom }) => mountRoom(room, secret))
}
