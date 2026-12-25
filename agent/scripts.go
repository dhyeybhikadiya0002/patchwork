package main

import (
	"fmt"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"
)

// The agent's own allow-list. The server has the same list, but the agent does not trust it:
// a job for any other name is refused here.
var scripts = map[string]func(allowChanges bool) (string, error){
	"system-info":   systemInfo,
	"disk-usage":    diskUsage,
	"top-processes": topProcesses,
	"network-info":  networkInfo,
	"clear-temp":    clearTemp,
}

func runScript(name string, allowChanges bool) (string, error) {
	fn, ok := scripts[name]
	if !ok {
		return "", fmt.Errorf("script %q is not on this agent's allow-list", name)
	}
	return fn(allowChanges)
}

func systemInfo(bool) (string, error) {
	inv := collectInventory("")
	total, avail := memory()
	return fmt.Sprintf("Host: %s\nOS: %s %s (%s/%s)\nCPU cores: %d\nMemory: %.1f GB total, %.1f GB free\nUptime: %s\nAgent: %s",
		inv.Hostname, inv.OS.Name, inv.OS.Version, runtime.GOOS, runtime.GOARCH, inv.CPUCores,
		float64(total)/(1<<30), float64(avail)/(1<<30), time.Duration(uptime())*time.Second, version), nil
}

func diskUsage(bool) (string, error) {
	var b strings.Builder
	for _, d := range disks() {
		pct := 0.0
		if d.SizeGb > 0 {
			pct = 100 * d.FreeGb / d.SizeGb
		}
		fmt.Fprintf(&b, "%-4s %8.1f GB free of %.1f GB (%.1f%%)\n", d.Mount, d.FreeGb, d.SizeGb, pct)
	}
	return strings.TrimSpace(b.String()), nil
}

func topProcesses(bool) (string, error) {
	var out []byte
	var err error
	if runtime.GOOS == "windows" {
		out, err = exec.Command("tasklist", "/fo", "table").Output()
	} else {
		out, err = exec.Command("ps", "-eo", "pid,comm,%cpu,%mem", "--sort=-%cpu").Output()
		if err != nil { // macOS ps has no --sort
			out, err = exec.Command("ps", "-Ao", "pid,comm,%cpu,%mem", "-r").Output()
		}
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	if len(lines) > 11 {
		lines = lines[:11]
	}
	return strings.Join(lines, "\n"), err
}

func networkInfo(bool) (string, error) {
	ifs, err := net.Interfaces()
	if err != nil {
		return "", err
	}
	var b strings.Builder
	for _, i := range ifs {
		if i.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := i.Addrs()
		var list []string
		for _, a := range addrs {
			list = append(list, a.String())
		}
		state := "down"
		if i.Flags&net.FlagUp != 0 {
			state = "up"
		}
		fmt.Fprintf(&b, "%-10s %-4s %s\n", i.Name, state, strings.Join(list, ", "))
	}
	return strings.TrimSpace(b.String()), nil
}

// clearTemp removes files older than 7 days from the system temp folder.
// Without -allow-changes it only lists what it would remove.
func clearTemp(allowChanges bool) (string, error) {
	dir := os.TempDir()
	cutoff := time.Now().Add(-7 * 24 * time.Hour)
	var old []string
	var size int64
	_ = filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || d.Type()&fs.ModeSymlink != 0 {
			return nil
		}
		info, err := d.Info()
		if err == nil && info.Mode().IsRegular() && info.ModTime().Before(cutoff) {
			old = append(old, p)
			size += info.Size()
		}
		return nil
	})
	sort.Strings(old)
	if !allowChanges {
		return fmt.Sprintf("Dry run: %d files (%.1f MB) older than 7 days in %s would be removed.", len(old), float64(size)/(1<<20), dir), nil
	}
	removed := 0
	for _, p := range old {
		if os.Remove(p) == nil {
			removed++
		}
	}
	return fmt.Sprintf("Removed %d of %d old files (%.1f MB) from %s.", removed, len(old), float64(size)/(1<<20), dir), nil
}
