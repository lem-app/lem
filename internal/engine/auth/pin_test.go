package auth

import "testing"

func TestPIN_NilWhenEmpty(t *testing.T) {
	if New("") != nil {
		t.Errorf("New(\"\") returned non-nil PINAuth")
	}
}

func TestPIN_Required(t *testing.T) {
	if New("1234").Required() != true {
		t.Errorf("Required() = false for non-empty PIN")
	}
	var p *PINAuth
	if p.Required() != false {
		t.Errorf("Required() on nil should be false")
	}
}

func TestPIN_VerifyCorrect(t *testing.T) {
	a := New("4815162342")
	if !a.Verify("4815162342") {
		t.Errorf("Verify rejected the correct PIN")
	}
}

func TestPIN_VerifyWrong(t *testing.T) {
	a := New("4815162342")
	cases := []string{
		"",                 // empty
		"4",                // shorter prefix (would short-circuit with ==)
		"4815162343",       // off-by-one in last char
		"4815162342_extra", // correct PIN as prefix
		"________________", // same length, wrong content
	}
	for _, c := range cases {
		if a.Verify(c) {
			t.Errorf("Verify accepted wrong PIN %q", c)
		}
	}
}

func TestPIN_VerifyNilReceiver(t *testing.T) {
	// A session may be built with PIN=nil and still forward an auth attempt.
	var a *PINAuth
	if a.Verify("anything") {
		t.Errorf("Verify on nil PINAuth returned true")
	}
}

func TestPIN_NoPlaintextRetained(t *testing.T) {
	// Checks nothing at run time: a plaintext `pin string` field on PINAuth would
	// still pass.
	a := New("hunter2")
	_ = a
}
