package main

import (
	"fmt"
	"os/exec"
	"runtime"
	"strings"
)

func runJob(j Job, allowChanges bool) JobResult {
	res := JobResult{JobID: j.ID, Installed: []string{}, Failed: []Failure{}}
	switch j.Spec.Kind {
	case "script":
		out, err := runScript(j.Spec.Script, allowChanges)
		res.OK = err == nil
		res.Output = out
		if err != nil {
			res.Output = strings.TrimSpace(out + "\n" + err.Error())
		}
	case "install":
		res = install(j, allowChanges)
	case "reboot":
		if !allowChanges {
			res.Output = "Dry run: start the agent with -allow-changes to allow reboots."
			return res
		}
		var err error
		if runtime.GOOS == "windows" {
			err = exec.Command("shutdown", "/r", "/t", "60").Run()
		} else {
			err = exec.Command("shutdown", "-r", "+1").Run()
		}
		res.OK = err == nil
		res.Output = "Reboot scheduled in 1 minute."
		if err != nil {
			res.Output = "Reboot failed: " + err.Error()
		}
	default:
		res.Output = "Unknown job kind: " + j.Spec.Kind
	}
	return res
}

func install(j Job, allowChanges bool) JobResult {
	res := JobResult{JobID: j.ID, Installed: []string{}, Failed: []Failure{}}
	var pkgs []string
	for _, id := range j.Spec.PatchIDs {
		pkg, err := aptPackage(id)
		if err != nil {
			res.Failed = append(res.Failed, Failure{ID: id, Error: err.Error()})
			continue
		}
		pkgs = append(pkgs, pkg)
	}
	if len(pkgs) > 0 && !allowChanges {
		for _, id := range j.Spec.PatchIDs {
			if _, err := aptPackage(id); err == nil {
				res.Failed = append(res.Failed, Failure{ID: id, Error: "dry run (agent started without -allow-changes)"})
			}
		}
		res.Output = "Dry run. Would run: apt-get install --only-upgrade -y " + strings.Join(pkgs, " ")
		return res
	}
	if len(pkgs) > 0 {
		args := append([]string{"install", "--only-upgrade", "-y"}, pkgs...)
		cmd := exec.Command("apt-get", args...)
		cmd.Env = append(cmd.Environ(), "DEBIAN_FRONTEND=noninteractive")
		out, err := cmd.CombinedOutput()
		res.Output = tail(string(out), 4000)
		for _, id := range j.Spec.PatchIDs {
			if _, perr := aptPackage(id); perr != nil {
				continue
			}
			if err != nil {
				res.Failed = append(res.Failed, Failure{ID: id, Error: fmt.Sprintf("apt-get: %v", err)})
			} else {
				res.Installed = append(res.Installed, id)
			}
		}
	}
	res.OK = len(res.Failed) == 0
	return res
}

func tail(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return "…" + s[len(s)-n:]
}
