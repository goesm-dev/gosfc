<template>
  <div class="sref-slot"><slot :set="SetEl" :calls="Calls()" />{{ props.Step }}</div>
</template>

<script setup lang="go">
import "syscall/js"

type Props struct {
	Step int `json:"step"`
}

// calls counts the calls of the function the parent's content of the slot
// uses as a function ref. Vue makes them while it patches this component.
calls := 0

func SetEl(js.Value) { calls++ }
func Calls() int     { return calls }
</script>
