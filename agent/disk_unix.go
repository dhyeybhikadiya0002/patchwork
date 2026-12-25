//go:build !windows

package main

import "syscall"

func disks() []Disk {
	var st syscall.Statfs_t
	if err := syscall.Statfs("/", &st); err != nil {
		return []Disk{}
	}
	bs := uint64(st.Bsize)
	gb := func(blocks uint64) float64 { return round1(float64(blocks*bs) / (1 << 30)) }
	return []Disk{{Mount: "/", SizeGb: gb(uint64(st.Blocks)), FreeGb: gb(uint64(st.Bavail))}}
}
