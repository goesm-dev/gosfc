<template>
  <input type="checkbox" :checked="Checked()" :aria-label="Label()" @change="Change">
</template>

<script setup lang="go">
import "github.com/goesm-dev/gosfc/vue"

type Props struct {
	Checked bool   `json:"checked"`
	Label   string `json:"label"`
}

emit := vue.Emitter()

func Checked() bool { return props.Checked }
func Label() string { return props.Label }
func Change()       { emit("change") }
</script>

<script>
export default { emits: ["change"] };
</script>
