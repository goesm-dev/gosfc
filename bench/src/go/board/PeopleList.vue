<template>
  <span v-for="id in IDs()" :key="id" class="person"><Avatar :id="id" />{{ Name(id) }}</span>
</template>

<script setup lang="go">
import (
	"syscall/js"

	"example.com/bench/src/ticket"
)

//goesm:import "./Avatar.vue"
var Avatar js.Value

type Props struct {
	IDs []string `json:"ids"`
}

func IDs() []string         { return props.IDs }
func Name(id string) string { return ticket.People[id].Name }
</script>
