//go:build !windows

package main

import (
	"os/exec"
	"syscall"
)

type platformProcHook struct{}

func configureServerCmd(cmd *exec.Cmd) {
	_ = cmd
}

func attachChildLifecycle(cmd *exec.Cmd) *platformProcHook {
	_ = cmd
	return nil
}

func (h *platformProcHook) close() {}

func signalServerGraceful(cmd *exec.Cmd) {
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Signal(syscall.SIGTERM)
	}
}
