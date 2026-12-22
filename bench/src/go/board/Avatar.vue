<template>
  <i class="avatar" :style="{ color: Color() }" aria-hidden="true">{{ Initial() }}</i>
</template>

<script setup lang="go">
import "example.com/bench/src/ticket"

type Props struct {
	ID string `json:"id"`
}

func Color() string { return ticket.People[props.ID].Color }
func Initial() string {
	for _, r := range ticket.People[props.ID].Name {
		return string(r)
	}
	return "?"
}
</script>
