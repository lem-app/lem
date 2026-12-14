package bytestream

import (
	"context"
	"errors"
	"io"
	"time"
)

const (
	// Keeps a framed chunk below the SCTP message-size ceiling.
	FrameSize = 32 << 10
	// BufferedAmount counts unacked bytes too, so this is a send window: anything beyond the
	// bandwidth-delay product is added latency. 1MB is at or under an ordinary path's BDP
	// and matches protocol.InitialStreamWindow.
	MaxBufferedAmount uint64 = 1 << 20
)

type FrameWriter interface {
	WriteDAT([]byte) error
	WriteFIN([]byte) error
	BufferedAmount() uint64
}

// Cancellation suppresses FIN because the whole session is already closing.
func Pump(ctx context.Context, src io.Reader, dst FrameWriter) (int64, error) {
	buf := make([]byte, FrameSize)
	var total int64
	for {
		n, readErr := src.Read(buf)
		if n > 0 {
			for dst.BufferedAmount() > MaxBufferedAmount {
				select {
				case <-ctx.Done():
					return total, ctx.Err()
				case <-time.After(time.Millisecond):
				}
			}
			select {
			case <-ctx.Done():
				return total, ctx.Err()
			default:
			}
			if err := dst.WriteDAT(buf[:n]); err != nil {
				return total, err
			}
			total += int64(n)
		}
		if readErr != nil {
			if ctx.Err() != nil {
				return total, ctx.Err()
			}
			finErr := dst.WriteFIN(nil)
			if readErr == io.EOF {
				return total, finErr
			}
			return total, errors.Join(readErr, finErr)
		}
	}
}

func WriteFull(w io.Writer, p []byte) error {
	for len(p) > 0 {
		n, err := w.Write(p)
		if n < 0 || n > len(p) {
			return errors.New("invalid write count")
		}
		p = p[n:]
		if err != nil {
			return err
		}
		if n == 0 {
			return io.ErrNoProgress
		}
	}
	return nil
}

func CloseWrite(v interface{}) error {
	if cw, ok := v.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return nil
}

func CloseRead(v interface{}) error {
	if cr, ok := v.(interface{ CloseRead() error }); ok {
		return cr.CloseRead()
	}
	return nil
}
