package main

import (
	"bufio"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"time"
)

func collectInventory(role string) Inventory {
	host, _ := os.Hostname()
	total, _ := memory()
	return Inventory{
		Hostname:     host,
		OS:           osInfo(),
		Role:         role,
		CPUCores:     runtime.NumCPU(),
		MemGb:        int((total + (1 << 29)) >> 30),
		AgentVersion: version,
	}
}

func collectReport(watch []string) Report {
	total, avail := memory()
	memPct := 0.0
	if total > 0 {
		memPct = round1(100 * float64(total-avail) / float64(total))
	}
	missing, _ := missingPatches()
	if missing == nil {
		missing = []PatchRef{}
	}
	return Report{
		Metrics: Metrics{
			CPUPct:    cpuPercent(),
			MemPct:    memPct,
			UptimeSec: uptime(),
			Disks:     disks(),
		},
		Services:      services(watch),
		Missing:       missing,
		PendingReboot: rebootRequired(),
		Results:       []JobResult{},
	}
}

func osInfo() OSInfo {
	switch runtime.GOOS {
	case "linux":
		if b, err := os.ReadFile("/etc/os-release"); err == nil {
			kv := parseOSRelease(string(b))
			return OSInfo{Family: "linux", Name: firstNonEmpty(kv["NAME"], "Linux"), Version: kv["VERSION_ID"]}
		}
		return OSInfo{Family: "linux", Name: "Linux"}
	case "darwin":
		v, _ := exec.Command("sw_vers", "-productVersion").Output()
		return OSInfo{Family: "macos", Name: "macOS", Version: strings.TrimSpace(string(v))}
	case "windows":
		v, _ := exec.Command("cmd", "/c", "ver").Output()
		return OSInfo{Family: "windows", Name: "Windows", Version: strings.TrimSpace(string(v))}
	}
	return OSInfo{Family: "linux", Name: runtime.GOOS}
}

// parseOSRelease reads KEY=value lines; values may be quoted.
func parseOSRelease(s string) map[string]string {
	out := map[string]string{}
	sc := bufio.NewScanner(strings.NewReader(s))
	for sc.Scan() {
		k, v, ok := strings.Cut(strings.TrimSpace(sc.Text()), "=")
		if !ok || strings.HasPrefix(k, "#") {
			continue
		}
		out[k] = strings.Trim(v, `"'`)
	}
	return out
}

// memory returns total and available bytes. Linux only; 0 elsewhere.
func memory() (uint64, uint64) {
	b, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0, 0
	}
	return parseMeminfo(string(b))
}

func parseMeminfo(s string) (total, avail uint64) {
	for _, line := range strings.Split(s, "\n") {
		f := strings.Fields(line)
		if len(f) < 2 {
			continue
		}
		n, _ := strconv.ParseUint(f[1], 10, 64)
		switch f[0] {
		case "MemTotal:":
			total = n * 1024
		case "MemAvailable:":
			avail = n * 1024
		}
	}
	return
}

// cpuPercent samples /proc/stat twice. Linux only; 0 elsewhere.
func cpuPercent() float64 {
	idle1, total1, ok := cpuTimes()
	if !ok {
		return 0
	}
	time.Sleep(250 * time.Millisecond)
	idle2, total2, ok := cpuTimes()
	if !ok || total2 <= total1 {
		return 0
	}
	return round1(100 * (1 - float64(idle2-idle1)/float64(total2-total1)))
}

func cpuTimes() (idle, total uint64, ok bool) {
	b, err := os.ReadFile("/proc/stat")
	if err != nil {
		return 0, 0, false
	}
	line, _, _ := strings.Cut(string(b), "\n")
	f := strings.Fields(line)
	if len(f) < 5 || f[0] != "cpu" {
		return 0, 0, false
	}
	for i, v := range f[1:] {
		n, _ := strconv.ParseUint(v, 10, 64)
		total += n
		if i == 3 || i == 4 { // idle + iowait
			idle += n
		}
	}
	return idle, total, true
}

func uptime() int64 {
	b, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return 0
	}
	f := strings.Fields(string(b))
	if len(f) == 0 {
		return 0
	}
	v, _ := strconv.ParseFloat(f[0], 64)
	return int64(v)
}

func services(names []string) []Service {
	out := []Service{}
	for _, n := range names {
		running, known := serviceRunning(n)
		if known {
			out = append(out, Service{Name: n, Running: running})
		}
	}
	return out
}

// serviceRunning reports whether a service runs, and whether this OS knows the service at all.
func serviceRunning(name string) (running, known bool) {
	switch runtime.GOOS {
	case "linux":
		out, _ := exec.Command("systemctl", "show", "-p", "LoadState,ActiveState", "--value", name).Output()
		f := strings.Fields(string(out))
		if len(f) < 2 || f[0] != "loaded" {
			return false, false
		}
		return f[1] == "active", true
	case "windows":
		out, err := exec.Command("sc", "query", name).Output()
		if err != nil {
			return false, false
		}
		return strings.Contains(string(out), "RUNNING"), true
	}
	return false, false
}

func rebootRequired() bool {
	_, err := os.Stat("/var/run/reboot-required")
	return err == nil
}

func round1(v float64) float64 { return float64(int64(v*10+0.5)) / 10 }

func firstNonEmpty(v ...string) string {
	for _, s := range v {
		if s != "" {
			return s
		}
	}
	return ""
}
