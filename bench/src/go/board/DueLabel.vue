<template>
  <span v-if="View()" :class="View().state">{{ View().text }} {{ View().time }}<em v-if="View().state === 'over'">（期限切れ）</em></span>
  <span v-else>—</span>
</template>

<script setup lang="go">
import "example.com/bench/src/ticket"

type Props struct {
	Due    *ticket.Due `json:"due"`
	Closed bool        `json:"closed"`
}

type view struct {
	Text  string `json:"text"`
	Time  string `json:"time"`
	State string `json:"state"`
}

func View() *view {
	if props.Due == nil {
		return nil
	}
	state := "later"
	if !props.Closed {
		state = ticket.DueState(*props.Due)
	}
	return &view{Text: ticket.DueText(*props.Due), Time: props.Due.Time, State: state}
}
</script>
