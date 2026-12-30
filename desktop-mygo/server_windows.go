//go:build windows

package main

import (
	"os/exec"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

type platformProcHook struct {
	once sync.Once
	job  windows.Handle
}

func configureServerCmd(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
}

// attachChildLifecycle binds the Node child to a Win32 Job Object with KILL_ON_JOB_CLOSE so
// even a hard crash or Task Manager termination of the shell never leaves an orphan node.exe holding games.db.
func attachChildLifecycle(cmd *exec.Cmd) *platformProcHook {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil
	}
	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{
		BasicLimitInformation: windows.JOBOBJECT_BASIC_LIMIT_INFORMATION{
			LimitFlags: windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
		},
	}
	if _, err := windows.SetInformationJobObject(
		job,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		uint32(unsafe.Sizeof(info)),
	); err != nil {
		_ = windows.CloseHandle(job)
		return nil
	}
	procHandle, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(cmd.Process.Pid))
	if err != nil {
		_ = windows.CloseHandle(job)
		return nil
	}
	assignErr := windows.AssignProcessToJobObject(job, procHandle)
	_ = windows.CloseHandle(procHandle)
	if assignErr != nil {
		_ = windows.CloseHandle(job)
		return nil
	}
	return &platformProcHook{job: job}
}

func (h *platformProcHook) close() {
	if h == nil {
		return
	}
	h.once.Do(func() {
		if h.job != 0 {
			_ = windows.CloseHandle(h.job)
			h.job = 0
		}
	})
}

func signalServerGraceful(cmd *exec.Cmd) {
	// Windows terminates gracefully via COVEL_EXIT_ON_STDIN_EOF=1 when stdin closes.
	_ = cmd
}
