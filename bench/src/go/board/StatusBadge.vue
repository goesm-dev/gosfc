<template>
  <button type="button" class="badge" :class="Class()" @click="Advance"><Icon :name="IconName()" />{{ Label() }}<small v-if="Active()"> {{ Progress() }}%</small></button>
</template>

<script setup lang="go">
import (
	"syscall/js"

	"github.com/goesm-dev/gosfc/vue"

	"example.com/bench/src/ticket"
)

//goesm:import "./Icon.vue"
var Icon js.Value

type Props struct {
	Status   string `json:"status"`
	Progress int    `json:"progress"`
}

var icons = map[string]string{"open": "circle", "active": "dot", "review": "eye", "done": "check"}

emit := vue.Emitter()

func Class() string    { return "badge-" + props.Status }
func IconName() string { return icons[props.Status] }
func Label() string    { return ticket.StatusLabel(props.Status) }
func Active() bool     { return props.Status == "active" }
func Progress() int    { return props.Progress }
func Advance()         { emit("advance") }
</script>
