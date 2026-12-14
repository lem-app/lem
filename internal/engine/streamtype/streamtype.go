package streamtype

type Stream interface {
	ID() uint32
	ConnectPath() string
	WriteSYN(payload []byte) error
	WriteDAT(payload []byte) error
	WriteFIN(payload []byte) error
	SendRaw(flags uint16, payload []byte) error
	BufferedAmount() uint64
}

type StreamHandler interface {
	Type() string
	OnConnect(path string) error
	OnSYN(s Stream, payload []byte, final bool) error
	OnDAT(s Stream, payload []byte) error
	OnFIN(s Stream, payload []byte) error
}

type FragmentHandler interface {
	OnFragment(s Stream, payload []byte, more bool) error
}

type ResetHandler interface {
	OnReset(s Stream, code, message string)
}
