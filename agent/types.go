package main

// These types match src/engine/model.ts on the server.

type Inventory struct {
	Hostname     string `json:"hostname"`
	OS           OSInfo `json:"os"`
	Role         string `json:"role"`
	CPUCores     int    `json:"cpuCores"`
	MemGb        int    `json:"memGb"`
	AgentVersion string `json:"agentVersion"`
}

type OSInfo struct {
	Family  string `json:"family"`
	Name    string `json:"name"`
	Version string `json:"version"`
}

type Disk struct {
	Mount  string  `json:"mount"`
	SizeGb float64 `json:"sizeGb"`
	FreeGb float64 `json:"freeGb"`
}

type Metrics struct {
	CPUPct    float64 `json:"cpuPct"`
	MemPct    float64 `json:"memPct"`
	UptimeSec int64   `json:"uptimeSec"`
	Disks     []Disk  `json:"disks"`
}

type Service struct {
	Name    string `json:"name"`
	Running bool   `json:"running"`
}

type PatchRef struct {
	ID             string `json:"id"`
	Title          string `json:"title"`
	Severity       string `json:"severity"`
	RequiresReboot bool   `json:"requiresReboot"`
	ReleasedAt     int64  `json:"releasedAt"`
}

type Report struct {
	Metrics       Metrics     `json:"metrics"`
	Services      []Service   `json:"services"`
	Missing       []PatchRef  `json:"missing"`
	PendingReboot bool        `json:"pendingReboot"`
	Results       []JobResult `json:"results"`
}

type JobSpec struct {
	Kind     string   `json:"kind"`
	PatchIDs []string `json:"patchIds,omitempty"`
	Reboot   string   `json:"reboot,omitempty"`
	Script   string   `json:"script,omitempty"`
}

type Job struct {
	ID   string  `json:"id"`
	Spec JobSpec `json:"spec"`
}

type Failure struct {
	ID    string `json:"id"`
	Error string `json:"error"`
}

type JobResult struct {
	JobID     string    `json:"jobId"`
	OK        bool      `json:"ok"`
	Output    string    `json:"output"`
	Installed []string  `json:"installed"`
	Failed    []Failure `json:"failed"`
}
