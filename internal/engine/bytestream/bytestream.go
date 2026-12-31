package bytestream

// BufferedAmount counts unacked bytes too, so this is a send window: anything beyond the
// bandwidth-delay product is added latency. 1MB is at or under an ordinary path's BDP
// and matches protocol.InitialStreamWindow.
const MaxBufferedAmount uint64 = 1 << 20
