// patchwork-agent: a small RMM agent. One binary, no dependencies.
//
// It enrolls once with a site token, then checks in on a timer. Each check-in sends
// inventory, metrics, services and missing patches, plus results of earlier jobs.
// The server answers with new jobs. The agent only runs jobs it knows: patch installs,
// a reboot, and the scripts in scripts.go. Anything that changes the machine needs -allow-changes.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
	"time"
)

const version = "0.1.0"

type config struct {
	server       string
	token        string
	statePath    string
	role         string
	once         bool
	allowChanges bool
}

type state struct {
	Server   string `json:"server"`
	DeviceID string `json:"deviceId"`
	Secret   string `json:"secret"`
}

var errAuth = errors.New("server rejected the device credentials")

func main() {
	var c config
	flag.StringVar(&c.server, "server", "http://localhost:8080", "Patchwork server URL")
	flag.StringVar(&c.token, "token", "", "site enrollment token (needed the first time)")
	flag.StringVar(&c.statePath, "state", ".patchwork-agent.json", "where to keep the device id and secret")
	flag.StringVar(&c.role, "role", "workstation", "workstation or server")
	flag.BoolVar(&c.once, "once", false, "check in once, run any jobs, report, and exit")
	flag.BoolVar(&c.allowChanges, "allow-changes", false, "allow installs, reboots and file cleanup (default: dry run)")
	flag.Parse()
	c.server = strings.TrimRight(c.server, "/")
	if c.role != "workstation" && c.role != "server" {
		log.Fatal("-role must be workstation or server")
	}
	a := &agent{cfg: c, http: &http.Client{Timeout: 20 * time.Second}}
	if err := a.run(); err != nil {
		log.Fatal(err)
	}
}

type agent struct {
	cfg     config
	http    *http.Client
	st      state
	results []JobResult
	watch   []string
}

func (a *agent) run() error {
	if err := a.loadOrEnroll(); err != nil {
		return err
	}
	backoff := 5 * time.Second
	for {
		next, err := a.checkIn()
		if errors.Is(err, errAuth) && a.cfg.token != "" {
			// The server forgot us (for example after a restart). Join again with the token.
			log.Print("credentials rejected, enrolling again")
			if err := a.enroll(); err != nil {
				return err
			}
			continue
		}
		if a.cfg.once {
			if err != nil {
				return err
			}
			if len(a.results) == 0 {
				return nil
			}
			// Send the results of the jobs we just ran, then stop.
			_, err = a.checkIn()
			return err
		}
		if err != nil {
			log.Printf("check-in failed: %v (retry in %s)", err, backoff)
			time.Sleep(backoff)
			backoff = min(backoff*2, time.Minute)
			continue
		}
		backoff = 5 * time.Second
		time.Sleep(next)
	}
}

func (a *agent) loadOrEnroll() error {
	if b, err := os.ReadFile(a.cfg.statePath); err == nil {
		if json.Unmarshal(b, &a.st) == nil && a.st.DeviceID != "" && a.st.Server == a.cfg.server {
			return nil
		}
	}
	if a.cfg.token == "" {
		return errors.New("not enrolled yet: pass -token")
	}
	return a.enroll()
}

func (a *agent) enroll() error {
	body := map[string]any{"token": a.cfg.token, "inventory": collectInventory(a.cfg.role)}
	var out struct {
		DeviceID string `json:"deviceId"`
		Secret   string `json:"secret"`
	}
	if err := a.post("/api/agent/enroll", body, "", &out); err != nil {
		return fmt.Errorf("enroll: %w", err)
	}
	a.st = state{Server: a.cfg.server, DeviceID: out.DeviceID, Secret: out.Secret}
	b, _ := json.Marshal(a.st)
	if err := os.WriteFile(a.cfg.statePath, b, 0o600); err != nil {
		return fmt.Errorf("save state: %w", err)
	}
	log.Printf("enrolled as %s", out.DeviceID)
	return nil
}

func (a *agent) checkIn() (time.Duration, error) {
	r := collectReport(a.watch)
	if a.results != nil {
		r.Results = a.results
	}
	var out struct {
		Jobs          []Job    `json:"jobs"`
		Watch         []string `json:"watch"`
		NextCheckInMs int      `json:"nextCheckInMs"`
	}
	if err := a.post("/api/agent/checkin", r, a.st.DeviceID+":"+a.st.Secret, &out); err != nil {
		return 0, err
	}
	a.results = nil
	firstWatch := a.watch == nil
	a.watch = out.Watch
	for _, j := range out.Jobs {
		log.Printf("job %s: %s", j.ID, j.Spec.Kind)
		a.results = append(a.results, runJob(j, a.cfg.allowChanges))
	}
	if firstWatch && len(a.watch) > 0 && len(a.results) == 0 && !a.cfg.once {
		// The first check-in did not know which services to watch. Report them soon.
		return 2 * time.Second, nil
	}
	return time.Duration(max(out.NextCheckInMs, 2000)) * time.Millisecond, nil
}

func (a *agent) post(path string, body any, auth string, out any) error {
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequest(http.MethodPost, a.cfg.server+path, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("content-type", "application/json")
	req.Header.Set("user-agent", "patchwork-agent/"+version)
	if auth != "" {
		req.Header.Set("authorization", "Bearer "+auth)
	}
	resp, err := a.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode == http.StatusUnauthorized && auth != "" {
		return errAuth
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%s: HTTP %d %s", path, resp.StatusCode, strings.TrimSpace(string(data)))
	}
	return json.Unmarshal(data, out)
}
