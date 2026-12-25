package main

import (
	"errors"
	"os/exec"
	"strings"
)

// missingPatches lists pending updates. Today it supports apt (Debian, Ubuntu).
// Other systems report none. The server learns patches from what agents report.
func missingPatches() ([]PatchRef, error) {
	if _, err := exec.LookPath("apt"); err != nil {
		return nil, nil
	}
	out, err := exec.Command("apt", "list", "--upgradable").Output()
	if err != nil {
		return nil, err
	}
	return parseAptUpgradable(string(out)), nil
}

// parseAptUpgradable reads `apt list --upgradable`. A line looks like:
// openssl/noble-updates,noble-security 3.0.13-0ubuntu3.5 amd64 [upgradable from: 3.0.13-0ubuntu3.4]
func parseAptUpgradable(s string) []PatchRef {
	var out []PatchRef
	for _, line := range strings.Split(s, "\n") {
		if !strings.Contains(line, "[upgradable from:") {
			continue
		}
		f := strings.Fields(line)
		if len(f) < 2 {
			continue
		}
		name, suites, _ := strings.Cut(f[0], "/")
		ver := f[1]
		sev := "moderate"
		if strings.Contains(suites, "-security") {
			sev = "important"
		}
		out = append(out, PatchRef{
			ID:             "apt:" + name + ":" + ver,
			Title:          name + " " + ver,
			Severity:       sev,
			RequiresReboot: needsReboot(name),
		})
	}
	return out
}

func needsReboot(pkg string) bool {
	return strings.HasPrefix(pkg, "linux-image") || strings.HasPrefix(pkg, "linux-modules") || pkg == "libc6" || pkg == "systemd"
}

// aptPackage turns a patch id back into a package name, or fails for ids from other systems.
func aptPackage(id string) (string, error) {
	parts := strings.Split(id, ":")
	if len(parts) < 3 || parts[0] != "apt" || parts[1] == "" || strings.ContainsAny(parts[1], " ;&|$`") {
		return "", errors.New("not an apt patch id")
	}
	return parts[1], nil
}
