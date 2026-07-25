output "security_group_id" {
  value       = aws_security_group.nextgen_sg.id
  description = "ID of the provisioned security group"
}
